package app.hapi.companion.ui.markdown

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withAnnotation
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.feature.chat.canReadSessionFiles
import app.hapi.companion.ui.theme.HapiExtendedColors
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.MarkdownTransforms
import app.hapi.protocol.markdown.MarkdownTransforms.FilePathLink
import app.hapi.protocol.markdown.MathBlockNode
import app.hapi.protocol.markdown.MathInlineNode
import app.hapi.protocol.markdown.SessionPathLinks
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableHead
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text as MdText
import org.commonmark.node.ThematicBreak

// ── Link handling ────────────────────────────────────────────────────────────

/**
 * Receives clicks on markdown links. The chat screen provides a confirm-aware
 * URL opener (`rememberChatLinkHandler`); file taps route to the session file
 * viewer once it exists (M4).
 */
interface MarkdownLinkHandler {
    /** A workspace file citation (`src/a.ts`, `hub/src/x.ts:345`, ...). */
    fun onFilePath(path: String, line: Int?)

    /**
     * A session citation (`/sessions/<id>` in text or a link target) — open
     * that session's chat (web `SessionPathAnchor` parity).
     */
    fun onSessionReference(sessionId: String)

    /**
     * A URL whose [HrefPolicy] decision is [HrefDecision.Allowed] or
     * [HrefDecision.ConfirmFirst]; blocked destinations never reach here --
     * they render as inert text.
     */
    fun onUrl(url: String, decision: HrefDecision)
}

internal object NoOpMarkdownLinkHandler : MarkdownLinkHandler {
    override fun onFilePath(path: String, line: Int?) = Unit
    override fun onSessionReference(sessionId: String) = Unit
    override fun onUrl(url: String, decision: HrefDecision) = Unit
}

val LocalMarkdownLinkHandler = staticCompositionLocalOf<MarkdownLinkHandler> { NoOpMarkdownLinkHandler }

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * Renders chat markdown with the shared HAPI pipeline: source transforms and
 * parser configuration come from `:core:protocol` ([MarkdownTransforms.parse]:
 * table repair, GFM tables/strikethrough/autolink, indented code disabled,
 * `$$`/`\[...\]`/`\(...\)` math extraction), then this walker maps the AST to
 * Compose. Display math renders through the offline KaTeX WebView
 * ([KaTeXMathBlock]); inline math is a declared v1 degradation (monospace TeX
 * via the code-span style) because an AnnotatedString cannot host a WebView
 * inline. `mermaid` fences render through the offline mermaid WebView
 * ([MermaidDiagramView], web-parity dispatch); other unknown fences degrade to
 * plain [CodeBlock]s; html blocks fall back to monospace text.
 */
@Composable
fun Markdown(text: String, modifier: Modifier = Modifier) {
    val cache = LocalMarkdownRenderCache.current
    val parsed = if (cache == null) {
        remember(text) { prepareDocument(text) }
    } else {
        // Ready hits have no placeholder frame when a LazyColumn cell returns.
        // A miss retains the previous revision until background parsing settles.
        val prepared by produceState(cache.cached(text), text, cache) {
            value = withContext(Dispatchers.Default) { cache.document(text) }
        }
        cache.cached(text) ?: prepared
    }
    val baseStyle = MaterialTheme.typography.bodyLarge.merge(HapiTypography.body)
    CompositionLocalProvider(LocalTextStyle provides baseStyle) {
        Column(modifier = modifier) {
            if (parsed != null) MarkdownBlockChildren(parsed.document, parsed)
            else Text(text)
        }
    }
}

/** Parsed AST plus the task-list markers stripped out of it (identity-keyed). */
internal class ParsedMarkdown(val document: Node, val taskMarkers: Map<Node, Boolean>)

private val TASK_MARKER = Regex("""^\[([ xX])\]\s+""")

/**
 * Parse + normalize GFM task-list items (`- [x] done`): the textual marker is
 * removed from the first text node and remembered per list item, so the walker
 * can draw a checkbox prefix (the task extension jar is not needed for this).
 */
internal fun prepareDocument(text: String): ParsedMarkdown {
    val document = MarkdownTransforms.parse(text)
    val markers = HashMap<Node, Boolean>()
    var node: Node? = document
    val stack = ArrayDeque<Node>()
    while (node != null) {
        if (node is ListItem) {
            val firstText = (node.firstChild as? Paragraph)?.firstChild as? MdText
            val literal = firstText?.literal
            val match = literal?.let { TASK_MARKER.find(it) }
            if (firstText != null && match != null) {
                markers[node] = match.groupValues[1] != " "
                firstText.literal = literal.removeRange(match.range)
            }
        }
        var child = node.firstChild
        while (child != null) {
            stack.addLast(child)
            child = child.next
        }
        node = stack.removeLastOrNull()
    }
    return ParsedMarkdown(document, markers)
}

// ── Block rendering ──────────────────────────────────────────────────────────

/**
 * Children of a container block, separated by context-aware gaps (iOS
 * `MarkdownBlockListView.spacing`): 24dp before a heading, 8dp after one,
 * 12dp between other blocks. Containers add no spacing of their own.
 */
@Composable
private fun MarkdownBlockChildren(parent: Node, parsed: ParsedMarkdown) {
    var previous: Node? = null
    var child = parent.firstChild
    while (child != null) {
        val gap = markdownBlockGap(child, previous)
        if (gap == 0.dp) {
            MarkdownBlock(child, parsed)
        } else {
            Box(Modifier.padding(top = gap)) { MarkdownBlock(child, parsed) }
        }
        previous = child
        child = child.next
    }
}

internal fun markdownBlockGap(block: Node, previous: Node?): Dp = when {
    previous == null -> 0.dp
    block is Heading -> 24.dp
    previous is Heading -> 8.dp
    else -> 12.dp
}

@Composable
private fun MarkdownBlock(node: Node, parsed: ParsedMarkdown) {
    when (node) {
        is Paragraph -> MarkdownInlineText(node)
        is Heading -> MarkdownInlineText(node, style = LocalTextStyle.current.merge(HapiTypography.heading(node.level)))
        is BlockQuote -> MarkdownBlockQuote(node, parsed)
        is BulletList -> MarkdownList(node, ordered = false, parsed = parsed)
        is OrderedList -> MarkdownList(node, ordered = true, parsed = parsed)
        is FencedCodeBlock -> {
            val code = node.literal.orEmpty().trimEnd('\n')
            val language = node.info?.trim()?.takeWhile { !it.isWhitespace() }?.ifEmpty { null }
            if (isMermaidFence(language)) {
                // Same dispatch as the web (`MARKDOWN_COMPONENTS_BY_LANGUAGE`
                // exact `mermaid` key): the fence renders as a diagram with
                // the code header and raw-source fallback kept around it.
                MermaidDiagramView(code = code)
            } else {
                CodeBlock(code = code, language = language)
            }
        }
        is IndentedCodeBlock -> CodeBlock(code = node.literal.orEmpty().trimEnd('\n'), language = null)
        is TableBlock -> MarkdownTable(node)
        is ThematicBreak -> HorizontalDivider(color = MaterialTheme.hapi.divider)
        is HtmlBlock -> HtmlBlockFallback(node.literal.orEmpty())
        is MathBlockNode -> KaTeXMathBlock(latex = node.latex)
        else -> if (node.firstChild != null) MarkdownBlockChildren(node, parsed)
    }
}

@Composable
private fun MarkdownBlockQuote(node: BlockQuote, parsed: ParsedMarkdown) {
    val colors = MaterialTheme.hapi
    // The bar is drawn instead of intrinsic-sized: `height(IntrinsicSize.Min)`
    // walks intrinsic height into the children, which crashes on
    // image-bearing spans (SubcomposeLayout cannot answer intrinsics) and
    // coerces the quote to the intrinsic estimate even without images.
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(topEnd = 12.dp, bottomEnd = 12.dp))
            .background(colors.blockquoteBackground)
            .drawBehind {
                drawRect(
                    color = colors.blockquoteBar,
                    topLeft = Offset.Zero,
                    size = Size(3.dp.toPx(), size.height),
                )
            },
    ) {
        Box(Modifier.width(3.dp))
        CompositionLocalProvider(LocalContentColor provides colors.blockquoteForeground) {
            Column(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            ) {
                MarkdownBlockChildren(node, parsed)
            }
        }
    }
}

@Composable
private fun MarkdownList(list: Node, ordered: Boolean, parsed: ParsedMarkdown) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        var index = (list as? OrderedList)?.markerStartNumber ?: 1
        var item = list.firstChild
        while (item != null) {
            if (item is ListItem) {
                val task = parsed.taskMarkers[item]
                val marker = when {
                    task == true -> "☑" // checked box
                    task == false -> "☐" // empty box
                    ordered -> "$index."
                    else -> "•" // bullet
                }
                MarkdownListItem(item, marker, ordered && task == null, parsed)
                index += 1
            }
            item = item.next
        }
    }
}

@Composable
private fun MarkdownListItem(item: ListItem, marker: String, ordered: Boolean, parsed: ParsedMarkdown) {
    Row {
        // Numbers keep a shared column so multi-digit lists align; bullets
        // sit close to their text (iOS: 8pt marker gap, first-baseline aligned).
        Text(
            text = marker,
            style = LocalTextStyle.current,
            color = MaterialTheme.hapi.textSecondary,
            textAlign = if (ordered) TextAlign.End else null,
            modifier = Modifier
                .alignByBaseline()
                .widthIn(min = if (ordered) 18.dp else 10.dp)
                .padding(end = 8.dp),
        )
        Column(Modifier.alignByBaseline()) {
            MarkdownBlockChildren(item, parsed)
        }
    }
}

@Composable
private fun HtmlBlockFallback(literal: String) {
    Text(
        text = literal.trimEnd('\n'),
        style = LocalTextStyle.current.copy(
            fontFamily = HapiTypography.monoFamily,
            fontSize = 14.sp,
            lineHeight = 20.sp,
        ),
        color = MaterialTheme.hapi.hint,
    )
}

// ── Table rendering ──────────────────────────────────────────────────────────

private class TableRowModel(val isHeader: Boolean, val cells: List<TableCell>)

@Composable
private fun MarkdownTable(table: TableBlock) {
    val colors = MaterialTheme.hapi
    val rows = remember(table) { collectTableRows(table) }
    if (rows.isEmpty()) return
    val columnCount = rows.maxOf { it.cells.size }

    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(12.dp))
            .background(colors.tableBackground)
            .horizontalScroll(rememberScrollState()),
    ) {
        TableGrid(rows, columnCount, colors)
    }
}

private fun collectTableRows(table: TableBlock): List<TableRowModel> {
    val rows = mutableListOf<TableRowModel>()
    var section = table.firstChild
    while (section != null) {
        val isHeader = section is TableHead
        var row = section.firstChild
        while (row != null) {
            if (row is TableRow) {
                val cells = mutableListOf<TableCell>()
                var cell = row.firstChild
                while (cell != null) {
                    if (cell is TableCell) cells.add(cell)
                    cell = cell.next
                }
                rows.add(TableRowModel(isHeader, cells))
            }
            row = row.next
        }
        section = section.next
    }
    return rows
}

/**
 * Content-sized grid: column widths come from the widest cell (capped so long
 * prose wraps), row backgrounds/dividers are dedicated measurables sized after
 * the cells, placed behind them. The whole grid lives in a horizontal scroller.
 */
@Composable
private fun TableGrid(rows: List<TableRowModel>, columnCount: Int, colors: HapiExtendedColors) {
    val cellStyle = LocalTextStyle.current.copy(fontSize = 16.sp, lineHeight = 24.sp)
    Layout(
        content = {
            rows.forEachIndexed { r, row ->
                Box(
                    Modifier
                        .layoutId("bg:$r")
                        .background(if (row.isHeader) colors.tableHeaderBackground else colors.tableBackground),
                )
                row.cells.forEachIndexed { c, cell ->
                    val alignment = cell.alignment
                    Box(
                        modifier = Modifier
                            .layoutId("cell:$r:$c")
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                        contentAlignment = when (alignment) {
                            TableCell.Alignment.CENTER -> Alignment.TopCenter
                            TableCell.Alignment.RIGHT -> Alignment.TopEnd
                            else -> Alignment.TopStart
                        },
                    ) {
                        MarkdownInlineText(
                            cell,
                            style = if (row.isHeader) cellStyle.copy(fontWeight = FontWeight.SemiBold) else cellStyle,
                            textAlign = when (alignment) {
                                TableCell.Alignment.CENTER -> TextAlign.Center
                                TableCell.Alignment.RIGHT -> TextAlign.End
                                else -> TextAlign.Start
                            },
                        )
                    }
                }
            }
        },
    ) { measurables, _ ->
        val cellCap = 320.dp.roundToPx()
        val cells = Array(rows.size) { arrayOfNulls<Measurable>(columnCount) }
        val backgrounds = arrayOfNulls<Measurable>(rows.size)
        for (measurable in measurables) {
            val id = measurable.layoutId as String
            val parts = id.split(':')
            when (parts[0]) {
                "bg" -> backgrounds[parts[1].toInt()] = measurable
                "cell" -> cells[parts[1].toInt()][parts[2].toInt()] = measurable
            }
        }

        val columnWidths = IntArray(columnCount)
        for (r in rows.indices) {
            for (c in 0 until columnCount) {
                val cell = cells[r][c] ?: continue
                val intrinsic = cell.maxIntrinsicWidth(Constraints.Infinity)
                columnWidths[c] = maxOf(columnWidths[c], minOf(intrinsic, cellCap))
            }
        }
        val tableWidth = columnWidths.sum()

        val placeables = Array(rows.size) { arrayOfNulls<Placeable>(columnCount) }
        val rowHeights = IntArray(rows.size)
        for (r in rows.indices) {
            for (c in 0 until columnCount) {
                val cell = cells[r][c] ?: continue
                val placeable = cell.measure(
                    Constraints(minWidth = columnWidths[c], maxWidth = columnWidths[c]),
                )
                placeables[r][c] = placeable
                rowHeights[r] = maxOf(rowHeights[r], placeable.height)
            }
        }
        val backgroundPlaceables = Array(rows.size) { r ->
            backgrounds[r]?.measure(Constraints.fixed(tableWidth, rowHeights[r]))
        }

        val tableHeight = rowHeights.sum()
        layout(tableWidth, tableHeight) {
            var y = 0
            for (r in rows.indices) {
                backgroundPlaceables[r]?.place(0, y)
                var x = 0
                for (c in 0 until columnCount) {
                    placeables[r][c]?.place(x, y)
                    x += columnWidths[c]
                }
                y += rowHeights[r]
            }
        }
    }
}

// ── Inline rendering ─────────────────────────────────────────────────────────

@Composable
private fun MarkdownInlineText(
    parent: Node,
    style: TextStyle = LocalTextStyle.current,
    textAlign: TextAlign? = null,
) {
    val handler = LocalMarkdownLinkHandler.current
    val colors = MaterialTheme.hapi
    val media = LocalChatMedia.current
    val resolvedStyle = if (textAlign != null) style.copy(textAlign = textAlign) else style
    val (annotated, images) = remember(parent, colors, handler, media) {
        val ctx = InlineContext(colors, handler, media)
        buildAnnotatedString { appendInlineChildren(parent, ctx, insideLink = false) } to ctx.images.toList()
    }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    val codeBackground = colors.inlineCodeBackground
    val hasCode = remember(annotated) { annotated.hasStringAnnotations(INLINE_CODE_TAG, 0, annotated.length) }
    // Inline-code chip backgrounds are drawn behind the laid-out text (see
    // drawInlineCodeBackgrounds); both branches below carry the same drawing.
    val onTextLayout: (TextLayoutResult) -> Unit = { if (hasCode) layout = it }
    val codeChipModifier = if (!hasCode) Modifier else Modifier.drawBehind {
        val result = layout ?: return@drawBehind
        if (result.layoutInput.text != annotated) return@drawBehind
        drawInlineCodeBackgrounds(result, codeBackground)
    }
    if (images.isEmpty()) {
        Text(text = annotated, style = resolvedStyle, onTextLayout = onTextLayout, modifier = codeChipModifier)
        return
    }
    // Inline image placeholders adapt to the measured column width (web
    // `max-w-full`); the subcompose only exists for image-bearing spans, and
    // the boundary keeps container intrinsic passes (table column sizing,
    // blockquote bars) off the subcompose — its intrinsics policy throws.
    IntrinsicSafeImageSpan(imageCount = images.size) {
        BoxWithConstraints {
            val density = LocalDensity.current
            val inlineContent = remember(images, maxWidth, density, media) {
                markdownImageInlineContent(images, maxWidth, density, media)
            }
            Text(
                text = annotated,
                style = resolvedStyle,
                inlineContent = inlineContent,
                onTextLayout = onTextLayout,
                modifier = codeChipModifier,
            )
        }
    }
}

private const val INLINE_CODE_TAG = "hapi-inline-code"

/**
 * Inline code chips hug the glyphs (iOS draws the run's font box, not the
 * 24sp line box): a rounded rect from just above the cap height to just below
 * the baseline, slightly outset horizontally, split per wrapped line.
 */
private fun DrawScope.drawInlineCodeBackgrounds(layout: TextLayoutResult, color: Color) {
    val text = layout.layoutInput.text
    val outset = 3.dp.toPx()
    val radius = CornerRadius(4.dp.toPx())
    // Sized from the paragraph font (code runs are a fixed em fraction of it),
    // so headings get proportionally taller chips.
    val fontPx = layout.layoutInput.style.fontSize.let { if (it.isSp) it.toPx() else 16.sp.toPx() }
    for (range in text.getStringAnnotations(INLINE_CODE_TAG, 0, text.length)) {
        var start = range.start
        while (start < range.end) {
            val line = layout.getLineForOffset(start)
            val lineEnd = minOf(range.end, layout.getLineEnd(line, visibleEnd = true))
            if (lineEnd <= start) {
                // Only trailing whitespace of this line is inside the run.
                start = layout.getLineEnd(line)
                continue
            }
            val first = layout.getBoundingBox(start)
            val last = layout.getBoundingBox(lineEnd - 1)
            val baseline = layout.getLineBaseline(line)
            drawRoundRect(
                color = color,
                topLeft = Offset(minOf(first.left, last.left) - outset, baseline - fontPx * 0.95f),
                size = Size(
                    (maxOf(first.right, last.right) - minOf(first.left, last.left)) + outset * 2,
                    fontPx * 1.3f,
                ),
                cornerRadius = radius,
            )
            start = maxOf(lineEnd, start + 1)
        }
    }
}

/** internal for the JVM link-routing and inline-image tests. */
internal class InlineContext(
    val colors: HapiExtendedColors,
    val handler: MarkdownLinkHandler,
    val media: ChatMedia,
) {
    /** Inline image specs in document order (ordinal = placeholder key suffix). */
    val images: MutableList<MarkdownInlineImageSpec> = mutableListOf()

    /** Alt texts of images that degraded to the link fallback, in document order. */
    val degradedImageAlts: MutableList<String> = mutableListOf()

    /** Counts every Image node seen, whether it renders or degrades (stable ids). */
    var imageOrdinal: Int = 0
        private set

    fun nextImageOrdinal(): Int = imageOrdinal++

    val linkStyles = TextLinkStyles(
        style = SpanStyle(
            color = colors.link,
            fontWeight = FontWeight.Medium,
            textDecoration = TextDecoration.Underline,
        ),
    )
    // JetBrains Mono's tall x-height reads larger than SF Mono at equal
    // size, so inline code steps down to 14sp in 16sp prose.
    val codeSpanStyle = SpanStyle(
        fontFamily = HapiTypography.monoFamily,
        fontSize = 0.875.em,
        color = colors.inlineCodeForeground,
    )
}

internal fun AnnotatedString.Builder.appendInlineChildren(
    parent: Node,
    ctx: InlineContext,
    insideLink: Boolean,
) {
    var node = parent.firstChild
    while (node != null) {
        appendInlineNode(node, ctx, insideLink)
        node = node.next
    }
}

private fun AnnotatedString.Builder.appendInlineNode(node: Node, ctx: InlineContext, insideLink: Boolean) {
    when (node) {
        is MdText -> {
            val literal = node.literal.orEmpty()
            if (insideLink) append(literal) else appendTextWithFilePaths(literal, ctx)
        }
        // Soft breaks collapse to spaces on the assistant surface (web parity;
        // user prompts get a breaks-preserving variant later).
        is SoftLineBreak -> append(' ')
        is HardLineBreak -> append('\n')
        is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
            appendInlineChildren(node, ctx, insideLink)
        }
        is StrongEmphasis -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
            appendInlineChildren(node, ctx, insideLink)
        }
        is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
            appendInlineChildren(node, ctx, insideLink)
        }
        is Code -> appendInlineCode(node.literal.orEmpty(), ctx, insideLink)
        is Link -> if (insideLink) appendInlineChildren(node, ctx, true) else appendLink(node, ctx)
        is Image -> appendImage(node, ctx)
        is HtmlInline -> append(node.literal.orEmpty())
        is MathInlineNode -> appendMathLiteral(node.latex, ctx)
        is MathBlockNode -> appendMathLiteral(node.latex, ctx)
        else -> appendInlineChildren(node, ctx, insideLink)
    }
}

/**
 * Inline math, declared v1 degradation: an [AnnotatedString] cannot host the
 * KaTeX WebView inline, so `\(...\)` and mid-paragraph `$$...$$` render as the
 * raw TeX in the code-span style (readable, copyable, clearly math). Block
 * math gets the full KaTeX treatment via [KaTeXMathBlock]; this branch only
 * fires for inline occurrences and for display nodes that could not be hoisted
 * out of their paragraph.
 */
private fun AnnotatedString.Builder.appendMathLiteral(latex: String, ctx: InlineContext) {
    appendCodeSpan(latex, ctx.codeSpanStyle)
}

/**
 * Plain prose: autolink workspace file citations and bare session citations
 * (web plugin order: session links before file links — both detectors are
 * disjoint by construction, session ids exclude dots while file paths require
 * a dotted allowlisted extension).
 */
internal fun AnnotatedString.Builder.appendTextWithFilePaths(literal: String, ctx: InlineContext) {
    val ordered = orderProseLinks(literal)
    if (ordered.isEmpty()) {
        append(literal)
        return
    }
    var cursor = 0
    for (link in ordered) {
        if (link.range.first > cursor) append(literal.substring(cursor, link.range.first))
        when (link) {
            is ProseLink.File -> appendFilePathLink(link.display, link.path, link.line, ctx, monospace = false)
            is ProseLink.Citation -> appendSessionLink(link.sessionId, link.display, ctx)
        }
        cursor = link.range.last + 1
    }
    if (cursor < literal.length) append(literal.substring(cursor))
}

/** One autolinked span of plain prose, in output order. */
internal sealed interface ProseLink {
    val range: IntRange

    data class File(val link: FilePathLink) : ProseLink {
        override val range get() = link.range
        val display get() = link.display
        val path get() = link.path
        val line get() = link.line
    }

    data class Citation(val citation: SessionPathLinks.SessionCitation) : ProseLink {
        override val range get() = citation.range
        val sessionId get() = citation.sessionId
        val display get() = citation.display
    }
}

/**
 * Merge the bare file-path and session-citation detectors into one list of
 * non-overlapping spans, sorted by position.
 *
 * The detectors are NOT always disjoint: `hapi.sh/sessions/abc` is a complete
 * session citation (dotted prefix segments are allowed) AND the file
 * detector's bare `name.ext` branch matches the `hapi.sh` prefix. Like the
 * web plugin order (session links run before file links), a citation wins:
 * every file match intersecting a citation range is dropped first, so the
 * merge below never has to move the cursor backwards and no text is
 * appended twice.
 */
internal fun orderProseLinks(literal: String): List<ProseLink> {
    val citations = SessionPathLinks.detectBareSessionCitations(literal)
    val fileLinks = MarkdownTransforms.detectFilePathLinks(literal)
        .filter { file -> citations.none { it.range.first <= file.range.last && file.range.first <= it.range.last } }
        .map { ProseLink.File(it) }
    return (fileLinks + citations.map { ProseLink.Citation(it) }).sortedBy { it.range.first }
}

private fun AnnotatedString.Builder.appendFilePathLink(
    display: String,
    path: String,
    line: Int?,
    ctx: InlineContext,
    monospace: Boolean,
) {
    val listener = LinkInteractionListener { ctx.handler.onFilePath(path, line) }
    withLink(LinkAnnotation.Clickable("hapi-file:$path", ctx.linkStyles, listener)) {
        if (monospace) {
            appendCodeSpan(display, ctx.codeSpanStyle.copy(color = ctx.colors.link))
        } else {
            append(display)
        }
    }
}

/** A `/sessions/<id>` citation: ordinary link text opening that session's chat. */
private fun AnnotatedString.Builder.appendSessionLink(sessionId: String, display: String, ctx: InlineContext) {
    val listener = LinkInteractionListener { ctx.handler.onSessionReference(sessionId) }
    withLink(LinkAnnotation.Clickable("hapi-session:$sessionId", ctx.linkStyles, listener)) {
        append(display)
    }
}

/** Inline code: whole-value file paths become links, everything else is a code span. */
private fun AnnotatedString.Builder.appendInlineCode(literal: String, ctx: InlineContext, insideLink: Boolean) {
    val whole = if (insideLink) null else MarkdownTransforms.matchWholeFilePath(literal)
    if (whole != null) {
        appendFilePathLink(whole.display, whole.path, whole.line, ctx, monospace = true)
    } else {
        appendCodeSpan(literal, ctx.codeSpanStyle)
    }
}

/** A code run plus the annotation [drawInlineCodeBackgrounds] paints behind. */
private fun AnnotatedString.Builder.appendCodeSpan(text: String, style: SpanStyle) {
    withAnnotation(INLINE_CODE_TAG, "") {
        withStyle(style) { append(text) }
    }
}

internal fun AnnotatedString.Builder.appendLink(node: Link, ctx: InlineContext) {
    val destination = node.destination.orEmpty()

    // Resolve by href before any label shape (web A() order: file path
    // first, session id second — markdown-text.tsx). The autolink heuristic
    // below used to run FIRST and swallowed every link whose label equals
    // its destination — including [/sessions/x](/sessions/x) citations and
    // [src/a.ts](src/a.ts) file links, which it reclassified as bare URLs;
    // scheme-less targets classify as Blocked there and rendered inert.
    // File URLs require workspace containment; other URLs keep their scheme
    // policy. Session ids exclude dots, file targets require an allowlisted extension.

    // Explicit [label](relative/file.ext) → session file viewer.
    val filePath = MarkdownTransforms.rewriteExplicitLinkTarget(destination, ctx.media.workspacePath())
    if (filePath != null) {
        val listener = LinkInteractionListener { ctx.handler.onFilePath(filePath, null) }
        withLink(LinkAnnotation.Clickable("hapi-file:$filePath", ctx.linkStyles, listener)) {
            appendInlineChildren(node, ctx, insideLink = true)
        }
        return
    }

    // Explicit [title](/sessions/<id>) → the cited session's chat.
    val citedSession = SessionPathLinks.parseSessionPathHref(destination)
    if (citedSession != null) {
        val listener = LinkInteractionListener { ctx.handler.onSessionReference(citedSession) }
        withLink(LinkAnnotation.Clickable("hapi-session:$citedSession", ctx.linkStyles, listener)) {
            appendInlineChildren(node, ctx, insideLink = true)
        }
        return
    }

    // Autolinked URLs (text == destination) may have swallowed trailing CJK
    // punctuation; split it back out as plain text (web parity).
    val onlyChild = node.firstChild
    val isAutolink = onlyChild is MdText && onlyChild.next == null && onlyChild.literal == destination
    if (isAutolink) {
        val split = MarkdownTransforms.stripCjkAutolinkArtifacts(destination)
        appendClassifiedLink(split.url, ctx) { append(split.url) }
        if (split.trailing.isNotEmpty()) append(split.trailing)
        return
    }

    appendClassifiedLink(destination, ctx) { appendInlineChildren(node, ctx, insideLink = true) }
}

/** Apply [HrefPolicy]: blocked → inert hint text; otherwise clickable via the handler. */
private fun AnnotatedString.Builder.appendClassifiedLink(
    url: String,
    ctx: InlineContext,
    content: AnnotatedString.Builder.() -> Unit,
) {
    when (val decision = HrefPolicy.classify(url)) {
        is HrefDecision.Blocked -> withStyle(SpanStyle(color = ctx.colors.hint)) { content() }
        else -> {
            val listener = LinkInteractionListener { ctx.handler.onUrl(url, decision) }
            withLink(LinkAnnotation.Clickable("url:$url", ctx.linkStyles, listener)) { content() }
        }
    }
}

/**
 * Inline image: real render via AnnotatedString inlineContent when the src is
 * a loadable image target ([markdownInlineImageSpec]: absolute `http(s)` /
 * protocol-relative remote URLs, or workspace files read through the session
 * file API); otherwise the classified-link fallback below. Placeholder ids are
 * unique per span (document order ordinal) and stable across recompositions
 * (same parse + media → same ids).
 */
private fun AnnotatedString.Builder.appendImage(node: Image, ctx: InlineContext) {
    val ordinal = ctx.nextImageOrdinal()
    val alt = imageAltText(node)
    val spec = markdownInlineImageSpec(
        destination = node.destination.orEmpty(),
        alt = alt,
        ordinal = ordinal,
        workspacePath = ctx.media.workspacePath(),
        canReadSessionFile = ctx.media.canReadSessionFiles(),
    )
    if (spec == null) {
        ctx.degradedImageAlts += alt.ifBlank { node.destination.orEmpty() }
        appendImageFallback(node, ctx)
        return
    }
    ctx.images += spec
    appendInlineContent(spec.id, alt.ifBlank { INLINE_IMAGE_ALT_FALLBACK })
}

/**
 * Degradation path: destination as a classified link with the alt text as the
 * label. Reached for denied srcs (web strips `data:` etc.), unrenderable
 * schemes, anchors / extension-less targets, and workspace-file srcs without
 * a session file reader (previews, tests) or outside the workspace.
 */
private fun AnnotatedString.Builder.appendImageFallback(node: Image, ctx: InlineContext) {
    val destination = node.destination.orEmpty()
    appendClassifiedLink(destination, ctx) {
        if (node.firstChild != null) appendInlineChildren(node, ctx, insideLink = true) else append(destination)
    }
}
