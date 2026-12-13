package app.hapi.companion.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFontFamilyResolver
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.markdown.CodeWrapState
import app.hapi.companion.ui.markdown.LocalCodeWrap
import app.hapi.companion.ui.theme.HapiExtendedColors
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.git.DiffChangeKind
import app.hapi.protocol.git.DiffFile
import app.hapi.protocol.git.DiffLineKind

/** Row count above which an embedded [DiffView] virtualizes its rows inside a bounded [LazyColumn]. */
private const val DIFF_LAZY_ROW_THRESHOLD = 60

/** Max viewport height for a virtualized embedded [DiffView] (inside Chat's outer `LazyColumn`). */
private val DIFF_EMBEDDED_MAX_HEIGHT = 560.dp

/**
 * Horizontal padding inside each diff row (10dp start + 10dp end + small
 * rounding buffer): what the widest row needs around it inside the scroller.
 * Internal so the width arithmetic is pinned by a test.
 */
internal val DIFF_ROW_HORIZONTAL_PADDING = 28.dp

/**
 * How many rows a scroll-mode diff measures to size its content — the widest
 * by [diffDisplayColumns] first.
 *
 * The bound is the point: a diff's widest row decides the scroller's width, and
 * the widest hand by estimate is what gets measured — a row outside it is not
 * the widest the estimate knows of. Measuring every row would instead run one
 * text-shaping pass per row of a document the [LazyColumn] has not even
 * composed yet.
 */
internal const val DIFF_WIDTH_CANDIDATE_LIMIT = 8

/** Web `text-[var(--app-hint)]/80`: the line-number columns. */
private const val DIFF_GUTTER_HINT_ALPHA = 0.8f

/** Web `text-[var(--app-hint)]/90`: the +/-/space marker, a span of its own. */
private const val DIFF_MARKER_HINT_ALPHA = 0.9f

/**
 * Where `DiffRowSplitter` writes a line's marker inside its body (`"  ± text"`:
 * two indent columns standing in for the web's `w-3` marker cell, the marker,
 * then one gap before the code).
 */
private const val DIFF_MARKER_INDEX = 2

/**
 * The diff body's two sizes — web `DiffInlineView`'s `size?: 'compact' |
 * 'comfortable'`: `text-xs` (12sp on a 16sp line box) and `text-sm leading-6`
 * (14sp on a 24sp box).
 *
 * The web passes nothing on chat and inline surfaces and gets `compact`, and
 * only the dialog asks for `comfortable`; [COMPACT] is the default here for the
 * same reason — a diff embedded in a transcript is the common case.
 */
enum class DiffTextSize {
    /** `text-xs`: 12sp / 16sp — the embedded chat diff. */
    COMPACT,

    /** `text-sm leading-6`: 14sp / 24sp — the full-screen reading size. */
    COMFORTABLE,
}

/** The row body's size in sp (web `text-xs` / `text-sm`). */
internal fun diffBodyFontSize(size: DiffTextSize): TextUnit = when (size) {
    DiffTextSize.COMPACT -> 12.sp
    DiffTextSize.COMFORTABLE -> 14.sp
}

/** The row body's line box in sp (web `text-xs`'s 16px lead / `leading-6`'s 24px). */
internal fun diffBodyLineHeight(size: DiffTextSize): TextUnit = when (size) {
    DiffTextSize.COMPACT -> 16.sp
    DiffTextSize.COMFORTABLE -> 24.sp
}

/**
 * The line-number columns' size in sp: web `DiffInlineView` sizes them apart
 * from the code it sits beside (`text-[10px]` when compact, `text-xs
 * leading-6` when comfortable), on the row's line box — which is what keeps a
 * number beside its own line.
 */
internal fun diffGutterFontSize(size: DiffTextSize): TextUnit = when (size) {
    DiffTextSize.COMPACT -> 10.sp
    DiffTextSize.COMFORTABLE -> 12.sp
}

/**
 * The ONE text style both branches draw a row with — the whole point: a wrapped
 * row and a scrolled row of the same diff are the same font ([HapiTypography.monoFamily],
 * the app's own mono token, never the platform's `FontFamily.Monospace`) at the
 * same [size].
 */
internal fun diffRowTextStyle(size: DiffTextSize): TextStyle = TextStyle(
    fontFamily = HapiTypography.monoFamily,
    fontSize = diffBodyFontSize(size),
    lineHeight = diffBodyLineHeight(size),
    letterSpacing = 0.sp,
)

/** [diffRowTextStyle]'s sibling for the line-number columns ([diffGutterFontSize] on the row's line box). */
internal fun diffGutterTextStyle(size: DiffTextSize): TextStyle = TextStyle(
    fontFamily = HapiTypography.monoFamily,
    fontSize = diffGutterFontSize(size),
    lineHeight = diffBodyLineHeight(size),
    letterSpacing = 0.sp,
)

/**
 * Renders one parsed [DiffFile] (`app.hapi.protocol.git.UnifiedDiffParser`):
 * header with path + add/remove badges + the global wrap toggle, hunk
 * headers, +/- tinted rows with dual line-number gutters. Starts compact
 * ([compact]) and expands in place beyond [compactLineLimit] rows.
 *
 * Like web `DiffView.tsx`, the body follows the global code-wrap switch
 * ([LocalCodeWrap]): off — horizontal scroll with one `Text` per row whose
 * shared content width is measured from the widest rows ([size]'s mono style
 * through [androidx.compose.ui.text.TextMeasurer], candidates picked by
 * [diffDisplayColumns]); on — each row splits into a fixed gutter cell plus a
 * soft-wrapping code cell. Large expanded diffs virtualize via [LazyColumn].
 *
 * [size] is the web's `size` prop: both branches, and [VirtualizedDiffList],
 * draw the same size for the same parameter. The header is deliberately
 * size-invariant, as it is on the web (`DiffInlineView`'s path stays
 * `text-[11px]` and its badges `text-[10px]` in both variants), so [size]
 * stops at the rows and their number columns.
 */
@Composable
fun DiffView(
    file: DiffFile,
    modifier: Modifier = Modifier,
    compact: Boolean = true,
    compactLineLimit: Int = 12,
    size: DiffTextSize = DiffTextSize.COMPACT,
) {
    val colors = MaterialTheme.hapi
    // Web `--app-fg`: what a context row reads in. Not the inline-code colour
    // it used to take — a diff's unchanged lines are body text, not code spans.
    val bodyText = MaterialTheme.hapiTokens.fg
    val codeWrap = LocalCodeWrap.current
    var expanded by rememberSaveable(file.displayPath, file.hunks.size) { mutableStateOf(!compact) }

    Column(
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .background(colors.codeBackground),
    ) {
        DiffHeader(file, colors, codeWrap)

        if (file.isBinary) {
            Text(
                text = stringResource(R.string.diff_binary_file),
                fontSize = 14.sp,
                color = colors.hint,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            )
            return@Column
        }
        if (file.hunks.isEmpty()) return@Column

        val rows = remember(file, colors, size, bodyText) { buildDiffRows(file, colors, size, bodyText) }
        val visible = if (expanded) rows else rows.take(compactLineLimit)
        val hidden = rows.size - visible.size

        if (codeWrap.wrap) {
            if (visible.size > DIFF_LAZY_ROW_THRESHOLD) {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = DIFF_EMBEDDED_MAX_HEIGHT),
                    contentPadding = PaddingValues(vertical = 4.dp),
                ) {
                    itemsIndexed(visible, key = { index, _ -> index }) { _, row ->
                        WrappedDiffRow(row, size)
                    }
                }
            } else {
                Column(modifier = Modifier.padding(vertical = 4.dp)) {
                    for (row in visible) {
                        WrappedDiffRow(row, size)
                    }
                }
            }
        } else {
            val measuredMaxDp = rememberMeasuredRowWidthDp(visible, size)
            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val contentWidth = chooseDiffContentWidth(maxWidth, measuredMaxDp)
                val hScroll = rememberScrollState()
                if (visible.size > DIFF_LAZY_ROW_THRESHOLD) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = DIFF_EMBEDDED_MAX_HEIGHT)
                            .horizontalScroll(hScroll),
                    ) {
                        LazyColumn(
                            modifier = Modifier
                                .width(contentWidth)
                                .heightIn(max = DIFF_EMBEDDED_MAX_HEIGHT),
                            contentPadding = PaddingValues(vertical = 4.dp),
                        ) {
                            itemsIndexed(visible, key = { index, _ -> index }) { _, row ->
                                UnwrappedDiffRow(row, size)
                            }
                        }
                    }
                } else {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(hScroll),
                    ) {
                        Column(
                            modifier = Modifier
                                .width(contentWidth)
                                .padding(vertical = 4.dp),
                        ) {
                            for (row in visible) {
                                UnwrappedDiffRow(row, size)
                            }
                        }
                    }
                }
            }
        }

        if (hidden > 0 || (expanded && rows.size > compactLineLimit)) {
            Text(
                text = if (hidden > 0) {
                    stringResource(R.string.diff_show_more, hidden)
                } else {
                    stringResource(R.string.diff_collapse)
                },
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            )
        }
    }
}

/**
 * Full-screen virtualized diff viewer for [app.hapi.companion.feature.files.FileViewerScreen].
 * Renders all [files] inside a single viewport-sized [LazyColumn] with zero
 * `IntrinsicSize.Max` measurement passes.
 *
 * [listState] is the caller's own (web `file.tsx` restores the page's scroller
 * from `sessionStorage` once the diff has parsed): the diff body is a list like
 * the source view's, so it keeps a place of its own. Null keeps the list
 * stateless, for a diff drawn as a specimen.
 *
 * [size] is [DiffView]'s own parameter and draws the same rows: the two viewers
 * differ in scrolling, not in type.
 */
@Composable
internal fun VirtualizedDiffList(
    files: List<DiffFile>,
    modifier: Modifier = Modifier,
    listState: LazyListState? = null,
    size: DiffTextSize = DiffTextSize.COMPACT,
) {
    val colors = MaterialTheme.hapi
    val bodyText = MaterialTheme.hapiTokens.fg
    val codeWrap = LocalCodeWrap.current
    // Both branches below are one list: the state is called unconditionally so
    // the wrap switch moves the rows, not the reader's place.
    val fallbackListState = rememberLazyListState()
    val state = listState ?: fallbackListState
    val items = remember(files, colors, size, bodyText) {
        buildList<DiffListEntry> {
            for ((fileIndex, file) in files.withIndex()) {
                add(DiffListEntry.Header(fileIndex, file))
                if (file.isBinary) {
                    add(DiffListEntry.BinaryNotice(fileIndex))
                } else if (file.hunks.isNotEmpty()) {
                    for ((rowIndex, row) in buildDiffRows(file, colors, size, bodyText).withIndex()) {
                        add(DiffListEntry.Line(fileIndex, rowIndex, row))
                    }
                }
            }
        }
    }

    if (codeWrap.wrap) {
        LazyColumn(
            state = state,
            modifier = modifier
                .fillMaxSize()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.codeBackground),
            contentPadding = PaddingValues(bottom = 12.dp),
        ) {
            itemsIndexed(items, key = { _, entry -> entry.key }) { _, entry ->
                when (entry) {
                    is DiffListEntry.Header -> DiffHeader(entry.file, colors, codeWrap)
                    is DiffListEntry.BinaryNotice -> Text(
                        text = stringResource(R.string.diff_binary_file),
                        fontSize = 14.sp,
                        color = colors.hint,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    )
                    is DiffListEntry.Line -> WrappedDiffRow(entry.row, size)
                }
            }
        }
    } else {
        val lineRows = remember(items) { items.mapNotNull { (it as? DiffListEntry.Line)?.row } }
        val measuredMaxDp = rememberMeasuredRowWidthDp(lineRows, size)
        val hScroll = rememberScrollState()
        BoxWithConstraints(
            modifier = modifier
                .fillMaxSize()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.codeBackground),
        ) {
            val contentWidth = chooseDiffContentWidth(maxWidth, measuredMaxDp)
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .horizontalScroll(hScroll),
            ) {
                LazyColumn(
                    state = state,
                    modifier = Modifier
                        .width(contentWidth)
                        .fillMaxHeight(),
                    contentPadding = PaddingValues(bottom = 12.dp),
                ) {
                    itemsIndexed(items, key = { _, entry -> entry.key }) { _, entry ->
                        when (entry) {
                            is DiffListEntry.Header -> DiffHeader(entry.file, colors, codeWrap)
                            is DiffListEntry.BinaryNotice -> Text(
                                text = stringResource(R.string.diff_binary_file),
                                fontSize = 14.sp,
                                color = colors.hint,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                            )
                            is DiffListEntry.Line -> UnwrappedDiffRow(entry.row, size)
                        }
                    }
                }
            }
        }
    }
}

private sealed interface DiffListEntry {
    val key: String

    data class Header(val fileIndex: Int, val file: DiffFile) : DiffListEntry {
        override val key: String = "h:$fileIndex"
    }

    data class BinaryNotice(val fileIndex: Int) : DiffListEntry {
        override val key: String = "b:$fileIndex"
    }

    data class Line(val fileIndex: Int, val rowIndex: Int, val row: DiffRow) : DiffListEntry {
        override val key: String = "r:$fileIndex:$rowIndex"
    }
}

@Composable
private fun WrappedDiffRow(row: DiffRow, size: DiffTextSize) {
    if (row.isHunkHeader) {
        Text(
            text = row.body,
            style = diffRowTextStyle(size),
            color = row.textColor,
            softWrap = true,
            modifier = Modifier
                .fillMaxWidth()
                .background(row.background)
                .padding(horizontal = 10.dp),
        )
    } else {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(row.background)
                .padding(horizontal = 10.dp),
        ) {
            Text(
                text = row.gutter,
                style = diffGutterTextStyle(size),
                softWrap = false,
                maxLines = 1,
            )
            Text(
                text = row.body,
                style = diffRowTextStyle(size),
                color = row.textColor,
                softWrap = true,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun UnwrappedDiffRow(row: DiffRow, size: DiffTextSize) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(row.background),
    ) {
        Text(
            text = row.combined,
            style = diffRowTextStyle(size),
            color = row.textColor,
            softWrap = false,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 10.dp),
        )
    }
}

/**
 * The widest row's width in dp, measured rather than estimated.
 *
 * [widestDiffLines] picks at most [DIFF_WIDTH_CANDIDATE_LIMIT] candidates by
 * display columns; [androidx.compose.ui.text.TextMeasurer] then measures those
 * with the row's own style ([diffRowTextStyle]) and no wrapping, and the widest
 * measurement is the answer. `columns × advance` was a Latin-only guess: a CJK
 * or emoji row draws two columns per glyph at an advance the mono Latin font
 * does not have, so the last characters of such a line sat past what the
 * scroller could reach.
 */
@Composable
private fun rememberMeasuredRowWidthDp(rows: List<DiffRow>, size: DiffTextSize): Dp {
    val density = LocalDensity.current
    val fonts = LocalFontFamilyResolver.current
    // A measurer of its own, not the theme's shared one: a diff row can be
    // arbitrarily long, and its layout should not sit in the cache the rest of
    // the app's text measures through.
    val measurer = rememberTextMeasurer()
    val style = diffRowTextStyle(size)
    val candidates = remember(rows) { widestDiffLines(rows.map { it.combined.text }) }
    return remember(candidates, style, measurer, density, fonts) {
        val widestPx = candidates.maxOfOrNull { line ->
            measurer.measure(
                text = AnnotatedString(line),
                style = style,
                softWrap = false,
                density = density,
                fontFamilyResolver = fonts,
            ).size.width
        } ?: 0
        with(density) { widestPx.toDp() }
    }
}

/**
 * The scroll container's content width: the visible width when the diff fits
 * inside it, otherwise the measured widest row plus that row's own horizontal
 * padding — never less than the viewport, so a short diff still paints its row
 * backgrounds edge to edge.
 */
internal fun chooseDiffContentWidth(
    availableDp: Dp,
    measuredMaxDp: Dp,
    horizontalPadding: Dp = DIFF_ROW_HORIZONTAL_PADDING,
): Dp = maxOf(availableDp, measuredMaxDp + horizontalPadding)

/**
 * How many display columns [text] takes in a monospace grid: East-Asian wide
 * and fullwidth characters and emoji take two, everything else one.
 *
 * An estimate, used only to choose which rows are worth measuring — ambiguous
 * width characters count as one, as a browser's `ch` grid treats them, and a
 * combining mark counts as one. [rememberMeasuredRowWidthDp] has the last word
 * on the width itself.
 */
internal fun diffDisplayColumns(text: String): Int {
    var columns = 0
    var index = 0
    while (index < text.length) {
        val codePoint = text.codePointAt(index)
        columns += if (isDoubleWidth(codePoint)) 2 else 1
        index += Character.charCount(codePoint)
    }
    return columns
}

/** The code points a monospace grid gives two columns (Unicode East-Asian W/F plus emoji). */
private fun isDoubleWidth(codePoint: Int): Boolean = when {
    // Latin, punctuation and everything else below the first wide block: one
    // column. Ordered first, so ordinary text pays one comparison a character.
    codePoint < 0x1100 -> false
    codePoint <= 0x115F -> true // Hangul Jamo initial consonants
    codePoint == 0x2329 || codePoint == 0x232A -> true // angle brackets
    codePoint in 0x2E80..0x303E -> true // CJK radicals, Kangxi, CJK symbols and punctuation
    codePoint in 0x3041..0x33FF -> true // kana, Bopomofo, Hangul compatibility jamo, CJK compatibility
    codePoint in 0x3400..0x4DBF -> true // CJK unified ideographs extension A
    codePoint in 0x4E00..0x9FFF -> true // CJK unified ideographs
    codePoint in 0xA000..0xA4CF -> true // Yi syllables and radicals
    codePoint in 0xA960..0xA97F -> true // Hangul Jamo extended-A
    codePoint in 0xAC00..0xD7A3 -> true // Hangul syllables
    codePoint in 0xF900..0xFAFF -> true // CJK compatibility ideographs
    codePoint in 0xFE10..0xFE19 -> true // vertical forms
    codePoint in 0xFE30..0xFE6F -> true // CJK compatibility forms, small form variants
    codePoint in 0xFF00..0xFF60 -> true // fullwidth forms
    codePoint in 0xFFE0..0xFFE6 -> true // fullwidth signs
    codePoint in 0x1F000..0x1F2FF -> true // mahjong, dominoes, cards, enclosed, regional indicators (flags)
    codePoint in 0x1F300..0x1F64F -> true // pictographs, emoticons
    codePoint in 0x1F680..0x1F6FF -> true // transport and map symbols
    codePoint in 0x1F900..0x1F9FF -> true // supplemental symbols and pictographs
    codePoint in 0x1FA70..0x1FAFF -> true // symbols and pictographs extended-A
    codePoint in 0x20000..0x3FFFD -> true // CJK unified ideographs extension B and beyond
    else -> false
}

/**
 * The at most [limit] lines worth measuring to size the scroller: the widest by
 * [diffDisplayColumns], in descending width. A diff no wider than [limit] is
 * taken whole — there is nothing to choose between lines that will all be
 * measured anyway.
 */
internal fun widestDiffLines(lines: List<String>, limit: Int = DIFF_WIDTH_CANDIDATE_LIMIT): List<String> {
    if (limit <= 0) return emptyList()
    if (lines.size <= limit) return lines
    return lines
        .map { diffDisplayColumns(it) to it }
        .sortedByDescending { (columns, _) -> columns }
        .take(limit)
        .map { (_, line) -> line }
}

@Composable
private fun DiffHeader(file: DiffFile, colors: HapiExtendedColors, codeWrap: CodeWrapState) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.codeHeaderBackground)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val title = when {
            file.changeKind == DiffChangeKind.RENAME || file.changeKind == DiffChangeKind.COPY ->
                "${file.oldPath ?: "?"} → ${file.newPath ?: "?"}"
            else -> file.displayPath
        }
        Text(
            text = title,
            fontFamily = HapiTypography.monoFamily,
            fontSize = 11.sp,
            letterSpacing = 0.5.sp,
            color = colors.codeHeaderForeground,
            maxLines = 1,
            overflow = TextOverflow.MiddleEllipsis,
            modifier = Modifier.weight(1f),
        )
        val kindLabel = when (file.changeKind) {
            DiffChangeKind.ADD -> "new"
            DiffChangeKind.DELETE -> "deleted"
            DiffChangeKind.RENAME -> "renamed"
            DiffChangeKind.COPY -> "copied"
            DiffChangeKind.MODIFY -> null
        }
        if (kindLabel != null) {
            Text(
                text = kindLabel,
                fontSize = 10.sp,
                color = colors.hint,
            )
        }
        DiffStatBadge(added = true, value = file.additions, colors = colors)
        DiffStatBadge(added = false, value = file.deletions, colors = colors)
        // Web `DiffWrapToggle` twin: same global switch as the CodeBlock
        // header, offered wherever a diff renders.
        IconButton(
            onClick = { codeWrap.onToggle(!codeWrap.wrap) },
            modifier = Modifier.size(48.dp),
        ) {
            // web `WrapIcon`, 18px.
            Icon(
                imageVector = HapiIcons.Wrap,
                contentDescription = stringResource(if (codeWrap.wrap) R.string.code_wrap_disable else R.string.code_wrap_enable),
                Modifier.size(18.dp),
                // Active state reads as on-surface; idle matches the label.
                tint = if (codeWrap.wrap) MaterialTheme.colorScheme.onSurface else colors.codeHeaderForeground,
            )
        }
    }
}

@Composable
private fun DiffStatBadge(added: Boolean, value: Int, colors: HapiExtendedColors) {
    Text(
        text = (if (added) "+" else "-") + value,
        fontSize = 10.sp,
        fontWeight = FontWeight.Medium,
        color = if (added) colors.diffAddText else colors.diffRemoveText,
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .background(if (added) colors.diffAddBackground else colors.diffRemoveBackground)
            .padding(horizontal = 7.dp, vertical = 1.dp),
    )
}

/**
 * One row of a diff, as both branches draw it.
 *
 * [gutter] and [body] are the pieces the wrap branch renders as separate cells;
 * [combined] is `gutter + body`, the single `Text` the scroll branch renders.
 * The span styles are the web `DiffInlineView`'s: the number columns at
 * `--app-hint`/80, the marker at `--app-hint`/90 as its own span, and the code
 * in [textColor] — tinted for an added or removed row, the body colour for a
 * context row, which the web leaves at `--app-fg`.
 */
internal class DiffRow(
    /** Line-number columns, hint at 80%; blank for hunk headers. */
    val gutter: AnnotatedString,
    /**
     * Marker + code: the marker's own span at hint/90, the code (and the indent
     * columns before the marker) in [textColor].
     */
    val body: AnnotatedString,
    /** [gutter] then [body] — the single-`Text` row of the scroll branch. */
    val combined: AnnotatedString,
    /** True for hunk headers (a full-width hint row with no gutter columns). */
    val isHunkHeader: Boolean,
    /** The row's fill: tinted for +/-, transparent for context, hunk tint for headers. */
    val background: Color,
    /** The row's own text colour (`--app-fg` for context, the diff tints for +/-). */
    val textColor: Color,
)

/**
 * Where a line's `±`/space marker sits inside its body ([DIFF_MARKER_INDEX],
 * clamped to the body) — the span web `DiffInlineView` colours on its own
 * (`text-[var(--app-hint)]/90`). The two indent columns before it are not part
 * of it: they take the row's colour, as the code column does.
 */
internal fun diffMarkerRange(body: String): IntRange {
    if (body.isEmpty()) return IntRange.EMPTY
    val start = minOf(DIFF_MARKER_INDEX, body.length - 1)
    return start..start
}

/**
 * Where a line's code span starts inside its body: the one-space gap after the
 * marker, then the code.
 */
internal fun diffContentRange(body: String): IntRange {
    if (body.isEmpty()) return IntRange.EMPTY
    val start = minOf(DIFF_MARKER_INDEX + 1, body.length)
    return if (start >= body.length) IntRange.EMPTY else start until body.length
}

/**
 * Builds a diff's rows — the model both branches draw from — with the web
 * `DiffInlineView`'s colours: only an added or removed row is tinted, a context
 * row keeps the body colour ([bodyTextColor], web `--app-fg`), and the marker
 * is a span of its own, so it stays the same grey on a green row as on a red
 * one and on a plain one.
 *
 * Pure: the theme's colours and the body colour come in as parameters, so the
 * produced spans can be pinned by a test.
 */
internal fun buildDiffRows(
    file: DiffFile,
    colors: HapiExtendedColors,
    size: DiffTextSize,
    bodyTextColor: Color,
): List<DiffRow> {
    val gutterStyle = SpanStyle(
        color = colors.hint.copy(alpha = DIFF_GUTTER_HINT_ALPHA),
        // The number columns carry their own size as a span too: the scroll
        // branch draws one `Text` for the whole row, and the numbers there must
        // stay the size the wrap branch's gutter cell draws.
        fontSize = diffGutterFontSize(size),
    )
    val markerStyle = SpanStyle(color = colors.hint.copy(alpha = DIFF_MARKER_HINT_ALPHA))

    val rows = mutableListOf<DiffRow>()
    for (text in DiffRowSplitter.rows(file)) {
        if (text.isHunkHeader) {
            val body = buildAnnotatedString {
                withStyle(SpanStyle(color = colors.hint)) { append(text.body) }
            }
            rows += DiffRow(
                gutter = AnnotatedString(""),
                body = body,
                combined = body,
                isHunkHeader = true,
                background = colors.diffHunkBackground,
                textColor = colors.hint,
            )
        } else {
            val (background, textColor) = when (text.kind) {
                DiffLineKind.ADD -> colors.diffAddBackground to colors.diffAddText
                DiffLineKind.REMOVE -> colors.diffRemoveBackground to colors.diffRemoveText
                // Web `DiffInlineView`: a context row is body text, not a code
                // span — `--app-fg`, not `--app-inline-code-fg`.
                DiffLineKind.CONTEXT, null -> Color.Transparent to bodyTextColor
            }
            val marker = diffMarkerRange(text.body)
            val content = diffContentRange(text.body)
            val body = buildAnnotatedString {
                if (marker.isEmpty()) {
                    append(text.body)
                } else {
                    // The indent columns before the marker keep the row's colour,
                    // as the code column does; the marker itself is web
                    // `DiffInlineView`'s own span (`text-[var(--app-hint)]/90`),
                    // so it stays the same grey on every kind of row.
                    append(text.body, 0, marker.first)
                    withStyle(markerStyle) { append(text.body, marker.first, marker.last + 1) }
                    if (!content.isEmpty()) {
                        withStyle(SpanStyle(color = textColor)) {
                            append(text.body, content.first, content.last + 1)
                        }
                    }
                }
            }
            val gutter = buildAnnotatedString { withStyle(gutterStyle) { append(text.gutter) } }
            rows += DiffRow(
                gutter = gutter,
                body = body,
                combined = gutter + body,
                isHunkHeader = false,
                background = background,
                textColor = textColor,
            )
        }
    }
    return rows
}
