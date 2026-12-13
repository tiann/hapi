package app.hapi.companion.ui.markdown

import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.R
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.State
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.Placeable
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt
import app.hapi.companion.feature.chat.ChatMedia
import app.hapi.companion.ui.components.ZoomableImageViewerDialog
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.ui.components.HapiSquareCheckGlyph
import app.hapi.companion.ui.components.HapiSquareGlyph
import app.hapi.companion.ui.theme.HapiExtendedColors
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.MarkdownTransforms
import app.hapi.protocol.markdown.MathBlockNode
import app.hapi.protocol.markdown.MathInlineNode
import app.hapi.protocol.markdown.SessionPathLinks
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
import androidx.compose.runtime.key
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import app.hapi.companion.feature.chat.blocks.LocalSearchMatch
import app.hapi.companion.feature.chat.blocks.LocalSearchWordAnchor
import app.hapi.companion.feature.chat.blocks.highlightSearchMatches
import app.hapi.companion.feature.chat.blocks.withRainbowWords
import app.hapi.companion.ui.theme.hapiTokens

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

    /**
     * A known in-app page (web SPA path, [HrefDecision.Navigate]): [target] is
     * this app's own route (`Routes`, `Navigation.kt`), so the host navigates
     * there instead of opening a browser. Blocked destinations never reach
     * here.
     */
    fun onSpaRoute(target: String)
}

private object NoOpMarkdownLinkHandler : MarkdownLinkHandler {
    override fun onFilePath(path: String, line: Int?) = Unit
    override fun onSessionReference(sessionId: String) = Unit
    override fun onUrl(url: String, decision: HrefDecision) = Unit
    override fun onSpaRoute(target: String) = Unit
}

val LocalMarkdownLinkHandler = staticCompositionLocalOf<MarkdownLinkHandler> { NoOpMarkdownLinkHandler }

// ── Streaming ────────────────────────────────────────────────────────────────

/**
 * How live the text being rendered is (web `MermaidStreamingContext`): whether
 * it is a part the agent is still writing, and whether that part ends inside a
 * fence nobody has closed yet. The transcript provides it for its live tail
 * ([app.hapi.companion.feature.chat.blocks.LocalStreamingBlocks]); everything
 * else renders as settled text.
 *
 * A settled document takes the ordinary path even when its last fence never
 * closes — that is a real parse error and mermaid's reason is worth showing.
 * A live tail is different: the missing closer is the next token, not a
 * mistake, so its diagram waits for the fence to close (see
 * [mermaidFenceSuppressed]).
 */
internal data class MarkdownStreaming(
    val isStreaming: Boolean = false,
    val hasUnclosedFence: Boolean = false,
)

internal val LocalMarkdownStreaming = staticCompositionLocalOf { MarkdownStreaming() }

// ── Entry point ──────────────────────────────────────────────────────────────

/**
 * Renders chat markdown with the shared HAPI pipeline: source transforms and
 * parser configuration come from `:core:protocol` ([MarkdownTransforms.parse]:
 * table repair, GFM tables/strikethrough/autolink, indented code disabled,
 * `$…$`/`$$`/`\[...\]`/`\(...\)` math extraction), then this walker maps the AST
 * to Compose. Display math renders through the offline KaTeX WebView
 * ([KaTeXMathBlock]); inline math takes a reserved box in the run and is drawn
 * into it from a KaTeX capture ([InlineMath], P6z), falling back to the raw TeX
 * when the renderer produces no ink. `mermaid` fences render through the offline
 * mermaid WebView ([MermaidDiagramView], web-parity dispatch); other unknown
 * fences degrade to plain [CodeBlock]s; html blocks fall back to monospace text.
 *
 * [preserveSoftBreaks] is web `remarkBreaks` (P6z): a single newline inside a
 * paragraph is a line break instead of a space. The user's own prompts render
 * that way (`user-bubble.tsx` passes `preserveSingleLineBreaks`); agent prose
 * keeps the collapsing default.
 */
@Composable
fun Markdown(text: String, modifier: Modifier = Modifier, preserveSoftBreaks: Boolean = false) {
    val streamingNow = !preserveSoftBreaks && LocalMarkdownStreaming.current.isStreaming
    MarkdownDocument(text, rememberMarkdownDocument(text, preserveSoftBreaks, streamingNow), modifier, preserveSoftBreaks)
}

/** Keep preparation and display separable so neighboring prose pieces can space their visible trees. */
@Composable
internal fun rememberMarkdownDocument(
    text: String,
    preserveSoftBreaks: Boolean = false,
    streamingNow: Boolean = false,
): ParsedMarkdown? {
    // Soft line breaks change rendering, not the parsed tree. The chat cache
    // works for prompts too. Keep the previous document only on the assistant
    // path: a prompt revision must show its own readable text on a cache miss.
    val cache = LocalMarkdownRenderCache.current
    val document = key(if (preserveSoftBreaks) text else null, cache) {
        if (cache == null) {
            remember(text) { prepareDocument(text) }
        } else {
            // The producer never parses on this thread: a miss joins the
            // cache's bounded queue — one flight per source, capped parse
            // concurrency, a cancellable wait — and the row keeps the previous
            // revision (or its own readable text) until the parse lands. A
            // source past the parse budget answers null and stays plain text:
            // its own words, unshortened.
            val ready = cache.cached(text)
            val prepared by produceState<PreparedMarkdownRevision?>(null, text, cache, streamingNow) {
                val previous = value?.takeIf { it.source == text }
                val exact = cache.cached(text) ?: when {
                    previous != null && !streamingNow -> cache.retainPrepared(previous)
                    previous != null -> previous.document
                    else -> cache.documentQueued(text, publish = !streamingNow)
                }
                value = exact?.let { PreparedMarkdownRevision(text, it) }
            }
            ready ?: prepared?.document
        }
    }
    // A non-blank prompt consisting solely of reference definitions has no
    // visible Markdown blocks. Keep the operator's original words in that case.
    return remember(document, preserveSoftBreaks) {
        document?.takeUnless { parsed ->
            preserveSoftBreaks && parsed.document.children().all { it is org.commonmark.node.LinkReferenceDefinition }
        }
    }
}

@Composable
internal fun MarkdownDocument(
    text: String,
    parsed: ParsedMarkdown?,
    modifier: Modifier = Modifier,
    preserveSoftBreaks: Boolean = false,
) {
    // The reading style is the theme's body token (the web's chat text,
    // 15/28), scaled by the display setting like every other reading surface.
    val baseStyle = LocalHapiTypeStyles.current.body
    // An ordinary text row (including cold plain fallback) never enters media composition,
    // looks up Coil, or starts a coroutine for an unopened gallery.
    val gallery = parsed?.takeIf { it.imageOrdinals.isNotEmpty() }?.let { document ->
        remember { MarkdownImageGalleryState() }.also { state ->
            state.request?.let { request -> OpenMarkdownGallery(document, request, onDismiss = state::close) }
        }
    }
    CompositionLocalProvider(
        LocalTextStyle provides baseStyle,
        LocalMarkdownImageGallery provides gallery,
    ) {
        // The web drops a last paragraph's bottom margin (`last:mb-0`), not a
        // list's, a quote's or a table's: what remains is room under the text.
        val trailing = parsed?.document?.lastChild?.let { blockMargins(it, last = true).bottom } ?: 0.dp
        Column(modifier = modifier.padding(bottom = trailing)) {
            if (parsed != null) {
                MarkdownBlockChildren(parsed.document, parsed, inListItem = false, preserveSoftBreaks = preserveSoftBreaks)
            } else {
                Text(text)
            }
        }
    }
}

/** The viewer's cross-image state and workspace reads exist only while a real image is open. */
@Composable
private fun OpenMarkdownGallery(parsed: ParsedMarkdown, request: MarkdownGalleryRequest, onDismiss: () -> Unit) {
    val media = LocalChatMedia.current
    val entries = remember(parsed, media) {
        markdownImageEntries(
            imageOrdinals = parsed.imageOrdinals,
            hubMediaUrl = media.hubMediaUrl,
            hasAuthedLoader = media.imageLoader != null,
            hasWorkspaceReader = media.readWorkspaceImageContent != null,
        )
    }
    val tapped = remember(request) { request.workspaceBytes?.let { mapOf(request.id to it) }.orEmpty() }
    val otherWorkspaceEntries = remember(entries, tapped) { entries.filter { it.workspacePath != null && it.id !in tapped } }
    val read = media.readWorkspaceImageContent
    val workspaceData = if (read != null && otherWorkspaceEntries.isNotEmpty()) {
        val data by produceState(tapped, otherWorkspaceEntries, read, request) {
            value = tapped + otherWorkspaceEntries.mapNotNull { entry ->
                markdownWorkspaceImageBytes(checkNotNull(entry.workspacePath), read)?.let { entry.id to it }
            }.toMap()
        }
        data
    } else tapped
    val visibleEntries = remember(entries, workspaceData) { markdownGalleryEntries(entries, workspaceData) }
    val openIndex = markdownImageIndex(visibleEntries, request.id)
    if (openIndex < 0) return
    // A gallery entry requiring hub credentials can only exist when it has the hub loader;
    // regular entries use the viewer's ordinary loader, not a transcript-level eager Coil lookup.
    val images = remember(visibleEntries, media, workspaceData) {
        markdownGalleryImages(visibleEntries, media, fallbackLoader = null, workspaceBytes = workspaceData)
    }
    ZoomableImageViewerDialog(images = images, initialIndex = openIndex, onDismiss = onDismiss)
}

/**
 * Parsed AST plus the task-list markers stripped out of it (identity-keyed),
 * and the document-order ordinal of every image node.
 *
 * The ordinal is assigned here, once per parse, rather than by each text run's
 * own counter: a placeholder id is the handle an image gallery taps through
 * ([MarkdownImageEntry]), and two paragraphs both counting from zero would give
 * two different pictures the same handle. [ParsedMarkdown.imageOrdinals] makes
 * the id unique across the whole segment and equal to the gallery's position.
 */
internal class ParsedMarkdown(
    val document: Node,
    val taskMarkers: Map<Node, Boolean>,
    val imageOrdinals: Map<Image, Int> = emptyMap(),
    /**
     * The document's very last block when it is a `mermaid` fence — the one a
     * streaming message can still be writing (P7a). An unclosed fence always
     * runs to the end of the source, so this is the only fence that can be
     * waiting on its closer; [mermaidFenceSuppressed] decides whether it must.
     */
    val trailingMermaidFence: Node? = null,
)

private val TASK_MARKER = Regex("""^\[([ xX])\]\s+""")

/**
 * Parse + normalize GFM task-list items (`- [x] done`): the textual marker is
 * removed from the first text node and remembered per list item, so the walker
 * can draw a checkbox prefix (the task extension jar is not needed for this).
 */
internal fun prepareDocument(text: String): ParsedMarkdown {
    val document = MarkdownTransforms.parse(text)
    return indexMarkdownDocument(document)
}

/** Normalize task markers and index image nodes in one document-order pass. */
internal fun indexMarkdownDocument(document: Node): ParsedMarkdown {
    var markers: HashMap<Node, Boolean>? = null
    var images: LinkedHashMap<Image, Int>? = null
    var node = document.firstChild
    while (node != null) {
        if (node is ListItem) {
            val firstText = (node.firstChild as? Paragraph)?.firstChild as? MdText
            val literal = firstText?.literal
            val match = literal?.let { TASK_MARKER.find(it) }
            if (firstText != null && match != null) {
                val tasks = markers ?: HashMap<Node, Boolean>().also { markers = it }
                tasks[node] = match.groupValues[1] != " "
                firstText.literal = literal.removeRange(match.range)
            }
        }
        if (node is Image) {
            val ordered = images ?: LinkedHashMap<Image, Int>().also { images = it }
            ordered[node] = ordered.size
        }
        node = nextInDocument(node, document)
    }
    return ParsedMarkdown(document, markers.orEmpty(), images.orEmpty(), trailingMermaidFence(document))
}

/** Iterative pre-order walk over the parser's linked tree, without a stack of siblings. */
private fun nextInDocument(node: Node, root: Node): Node? {
    node.firstChild?.let { return it }
    var current = node
    while (current !== root) {
        current.next?.let { return it }
        current = current.parent ?: return null
    }
    return null
}

/**
 * The document's last leaf block when that block is a `mermaid` fence.
 *
 * An unclosed fence swallows everything to the end of the source, so the fence
 * a streaming tail is still writing is always the last one — and it may sit
 * inside a list or a quote (`- item` then an indented fence), which is why the
 * descent follows last children rather than the document's own last child.
 */
internal fun trailingMermaidFence(document: Node): Node? {
    var node: Node = document
    while (true) {
        node = node.lastChild ?: break
    }
    return (node as? FencedCodeBlock)?.takeIf { isMermaidFence(fenceLanguage(node)) }
}

/** A fence's language: the first word of its info string, as the web reads it. */
private fun fenceLanguage(node: FencedCodeBlock): String? =
    node.info?.trim()?.takeWhile { !it.isWhitespace() }?.ifEmpty { null }

// ── Block rendering ──────────────────────────────────────────────────────────

/**
 * The blocks of [parent], at the distances this client reads best at.
 *
 * The spacing is Android's, not the web's: a browser stacks blocks by collapsing
 * CSS margins (`my-2.5`, `my-6`, the `p + ul` special case), which leaves a
 * paragraph 10px from its neighbour and a heading almost touching the text it
 * titles. A phone held closer, at a larger relative text size, wants the opposite
 * — air between paragraphs, and a heading that owns the block under it. So:
 *
 * * two blocks are [MarkdownMetrics.TextGap] apart, whichever kinds they are;
 * * text followed by a list, a quote or a table keeps a slightly wider
 *   [MarkdownMetrics.TextToBlockGap], the break the browser's `p + ul` rule was
 *   reaching for;
 * * a heading closes the gap itself ([HeadingMetrics.bottom]): what follows a
 *   title is its own section, and the title hugs it;
 * * the document's first block starts flush and its last one drops the bottom
 *   margin, so a message's text does not float in its bubble.
 *
 * A list item's own text is bare markup, so a paragraph that is an item's only
 * block has no margins of its own.
 */
@Composable
private fun MarkdownBlockChildren(
    parent: Node,
    parsed: ParsedMarkdown,
    inListItem: Boolean,
    preserveSoftBreaks: Boolean = false,
) {
    // "Loose" items — more than one paragraph — wrap each in a `<p>` too.
    val looseItem = inListItem && parent.children().count { it is Paragraph } > 1
    val children = parent.children().toList()
    children.forEachIndexed { index, node ->
        val first = index == 0
        val last = index == children.lastIndex
        val own = blockMargins(node, looseItem, first, last)
        val gap = if (first) {
            own.top
        } else {
            val above = children[index - 1]
            val below = blockMargins(above, looseItem, first = false, last = false).bottom
            when {
                // A title owns what follows it.
                above is Heading -> below
                // Text, then a block that starts a new shape: a hair more room.
                !inListItem && above is Paragraph &&
                    (node is BulletList || node is OrderedList || node is BlockQuote || node is TableBlock) ->
                    MarkdownMetrics.TextToBlockGap
                else -> maxOf(below, own.top)
            }
        }
        // A list inside an item steps in past its parent's marker, so a level is
        // a level the reader can see; the parent's own text keeps the item's
        // indent at every depth.
        val nestedListInset = if (inListItem && (node is BulletList || node is OrderedList)) NestedListInset else 0.dp
        key(node) {
            Box(Modifier.padding(top = gap, start = nestedListInset)) {
                MarkdownBlock(node, parsed, inListItem, preserveSoftBreaks)
            }
        }
    }
}

private fun Node.children(): Sequence<Node> = generateSequence(firstChild) { it.next }

/** A block's own margins, top and bottom. */
private class BlockMargins(val top: Dp, val bottom: Dp)

/**
 * The vertical rhythm of a markdown message on a phone. Every number here is a
 * reading decision, not a transcription: the web's values are margin pairs a
 * browser collapses (10, 13.6, 16), and this client lays blocks out one under
 * the other at a fixed distance instead.
 */
internal object MarkdownMetrics {
    /** Between two blocks of prose. */
    val TextGap = 12.dp

    /** Between text and a block that starts a shape of its own (list, quote, table). */
    val TextToBlockGap = 16.dp

    /** Between two items of one list. */
    val ListItemGap = 8.dp

    /** Around a quote or a table. */
    val BlockGap = 14.dp

    /** Around a horizontal rule — a rule wants air on both sides to read as a break. */
    val RuleGap = 20.dp

    /** Around a display formula. */
    val MathGap = 16.dp
}

/** A block's own margins; the first and last children lose the paragraph's. */
private fun blockMargins(node: Node, inLooseItem: Boolean = false, first: Boolean = false, last: Boolean = false): BlockMargins = when (node) {
    // A tight item's text is not wrapped in a `<p>`, so it has no margins of its own.
    is Paragraph -> if (!inLooseItem && node.parent is ListItem) {
        BlockMargins(0.dp, 0.dp)
    } else {
        BlockMargins(if (first) 0.dp else MarkdownMetrics.TextGap, if (last) 0.dp else MarkdownMetrics.TextGap)
    }
    is Heading -> headingMetrics(node.level).let { metrics ->
        BlockMargins(if (first) 0.dp else metrics.top, if (last) 0.dp else metrics.bottom)
    }
    is BulletList, is OrderedList -> BlockMargins(MarkdownMetrics.TextGap, MarkdownMetrics.TextGap)
    is BlockQuote, is TableBlock -> BlockMargins(MarkdownMetrics.BlockGap, MarkdownMetrics.BlockGap)
    is ThematicBreak -> BlockMargins(MarkdownMetrics.RuleGap, MarkdownMetrics.RuleGap)
    is MathBlockNode -> BlockMargins(MarkdownMetrics.MathGap, MarkdownMetrics.MathGap)
    // Code blocks and raw HTML carry their own box, with no margin of their own.
    else -> BlockMargins(0.dp, 0.dp)
}

/**
 * What one heading level is on this client, as multiples of the reading text it
 * sits in: a size, a line, a weight, a tracking, and the room above and below it.
 *
 * Relative on purpose. The reading text is the theme's body token — 15/28, and
 * whatever the reader's display setting scaled it to — so a heading measured
 * against it grows with that setting instead of staying at one size while the
 * prose around it changes. The scale itself is this client's, not the browser's:
 * the first three levels are larger than the body (the web's are a 16px root's
 * 1.05/1.0/0.95, and an h4 at 0.92em is smaller than the text it introduces),
 * the last three stay readable at a phone's distance, and the room under each is
 * small so a title reads as belonging to the section it opens.
 */
internal class HeadingMetrics(
    /** The size, as a multiple of the body's [androidx.compose.ui.text.TextStyle.fontSize]. */
    val sizeScale: Float,
    /** The line, as a multiple of the body's line height. */
    val lineScale: Float,
    val fontWeight: FontWeight,
    val letterSpacing: TextUnit,
    val top: Dp,
    val bottom: Dp,
)

internal fun headingMetrics(level: Int): HeadingMetrics = when (level.coerceIn(1, 6)) {
    1 -> HeadingMetrics(1.4f, 1f, FontWeight.SemiBold, (-0.02).em, 24.dp, 8.dp)
    2 -> HeadingMetrics(1.2f, 0.93f, FontWeight.SemiBold, (-0.015).em, 20.dp, 6.dp)
    3 -> HeadingMetrics(1.1f, 0.857f, FontWeight.SemiBold, (-0.005).em, 18.dp, 5.dp)
    4 -> HeadingMetrics(1f, 0.786f, FontWeight.SemiBold, 0.sp, 16.dp, 4.dp)
    5 -> HeadingMetrics(0.933f, 0.714f, FontWeight.SemiBold, 0.sp, 14.dp, 3.dp)
    else -> HeadingMetrics(0.867f, 0.643f, FontWeight.SemiBold, 0.01.sp, 12.dp, 3.dp)
}

/** [level]'s size for a body of [bodySizeSp] — what [headingStyle] computes. */
internal fun headingFontSizeSp(level: Int, bodySizeSp: Float = 15f): Float =
    bodySizeSp * headingMetrics(level).sizeScale

/** [level]'s line for a body line of [bodyLineSp] — what [headingStyle] computes. */
internal fun headingLineHeightSp(level: Int, bodyLineSp: Float = 28f): Float =
    bodyLineSp * headingMetrics(level).lineScale

@Composable
private fun MarkdownBlock(
    node: Node,
    parsed: ParsedMarkdown,
    inListItem: Boolean,
    preserveSoftBreaks: Boolean = false,
) {
    when (node) {
        is Paragraph -> MarkdownInlineText(node, parsed, preserveSoftBreaks = preserveSoftBreaks)
        // Web `markdown-text.tsx` renders h1–h6 as real `<h1>`–`<h6>` elements,
        // so a reader is told a section starts here. Only the role is added:
        // the type stays the one `headingStyle` already picked, and the block
        // stays its own node — nothing is merged into the paragraphs around it.
        is Heading -> MarkdownInlineText(
            node,
            parsed,
            style = headingStyle(node.level),
            modifier = Modifier.semantics { heading() },
            preserveSoftBreaks = preserveSoftBreaks,
        )
        is BlockQuote -> MarkdownBlockQuote(node, parsed, preserveSoftBreaks)
        is BulletList -> MarkdownList(node, ordered = false, parsed = parsed, preserveSoftBreaks = preserveSoftBreaks)
        is OrderedList -> MarkdownList(node, ordered = true, parsed = parsed, preserveSoftBreaks = preserveSoftBreaks)
        is FencedCodeBlock -> {
            val code = node.literal.orEmpty().trimEnd('\n')
            val language = fenceLanguage(node)
            if (isMermaidFence(language)) {
                // Same dispatch as the web (`MARKDOWN_COMPONENTS_BY_LANGUAGE`
                // exact `mermaid` key): the fence renders as a diagram with
                // the code header and raw-source fallback kept around it. While
                // the message is still being written and this is the fence whose
                // closer has not arrived, the source is all there is — web
                // `skipStreamingUnclosed` (P7a).
                MermaidDiagramView(
                    code = code,
                    streamingPending = mermaidFenceSuppressed(
                        streaming = LocalMarkdownStreaming.current,
                        isTrailingFence = node === parsed.trailingMermaidFence,
                    ),
                )
            } else {
                // Markdown's block (web `SyntaxHighlighter` + `CodeHeader`): 14/20, labelled
                // with the language or "text", the code 16px from the right edge.
                CodeBlock(
                    code = code,
                    language = language?.takeIf { it != "unknown" },
                    compact = false,
                    codeEndPadding = 16.dp,
                    fallbackLabel = stringResource(R.string.code_plain_fallback),
                )
            }
        }
        is IndentedCodeBlock -> CodeBlock(
            code = node.literal.orEmpty().trimEnd('\n'),
            language = null,
            compact = false,
            codeEndPadding = 16.dp,
            fallbackLabel = stringResource(R.string.code_plain_fallback),
        )
        is TableBlock -> MarkdownTable(node, parsed, preserveSoftBreaks)
        is ThematicBreak -> HorizontalDivider(color = MaterialTheme.hapi.divider)
        is HtmlBlock -> HtmlBlockFallback(node.literal.orEmpty())
        is MathBlockNode -> KaTeXMathBlock(latex = node.latex)
        else -> if (node.firstChild != null) {
            MarkdownBlockChildren(node, parsed, inListItem, preserveSoftBreaks)
        }
    }
}

@Composable
private fun headingStyle(level: Int): TextStyle {
    // The scale is [headingMetrics] — this client's own, sized for a phone held
    // at reading distance rather than for the browser's 16px root. The body's
    // other properties (family, colour, line-box handling) are kept.
    val base = LocalTextStyle.current
    val metrics = headingMetrics(level)
    val bodySize = base.fontSize.takeIf { it.isSp } ?: 15.sp
    val bodyLine = base.lineHeight.takeIf { it.isSp } ?: 28.sp
    return base.copy(
        fontSize = bodySize * metrics.sizeScale,
        lineHeight = bodyLine * metrics.lineScale,
        fontWeight = metrics.fontWeight,
        letterSpacing = metrics.letterSpacing,
    )
}

/**
 * A quote: a bar down its left side with the words on a tinted plate. The bar is
 * thick enough to read as a mark at phone distance (4dp, not a hairline), the
 * plate's own corners are rounded on the trailing edge only ([QuoteRadius]), and
 * the words keep the body's line — a quote is read, not skimmed, so it does not
 * shrink.
 */
@Composable
private fun MarkdownBlockQuote(node: BlockQuote, parsed: ParsedMarkdown, preserveSoftBreaks: Boolean = false) {
    val colors = MaterialTheme.hapi
    Row(
        modifier = Modifier
            .height(IntrinsicSize.Min)
            .clip(RoundedCornerShape(topEnd = QuoteRadius, bottomEnd = QuoteRadius))
            .background(colors.blockquoteBackground),
    ) {
        Box(
            Modifier
                .width(QuoteBarWidth)
                .fillMaxHeight()
                .background(colors.blockquoteBar),
        )
        CompositionLocalProvider(LocalContentColor provides colors.blockquoteForeground) {
            Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp)) {
                MarkdownBlockChildren(node, parsed, inListItem = false, preserveSoftBreaks = preserveSoftBreaks)
            }
        }
    }
}

/** The quote plate's trailing corners (the bar keeps the leading edge square). */
private val QuoteRadius = 14.dp

/** The quote's leading bar: a mark, not a hairline. */
private val QuoteBarWidth = 4.dp

@Composable
private fun MarkdownList(
    list: Node,
    ordered: Boolean,
    parsed: ParsedMarkdown,
    preserveSoftBreaks: Boolean = false,
) {
    // Items are further apart than a browser puts them (6px): at 12/16 lines a
    // phone's touch targets and the wrapped text of one item run together.
    Column(verticalArrangement = Arrangement.spacedBy(MarkdownMetrics.ListItemGap)) {
        var index = (list as? OrderedList)?.markerStartNumber ?: 1
        var item = list.firstChild
        while (item != null) {
            if (item is ListItem) {
                val task = parsed.taskMarkers[item]
                val marker = when {
                    task != null -> null // task rows draw a glyph marker instead
                    ordered -> "$index."
                    else -> null // bullet rows draw a disc
                }
                MarkdownListItem(item, marker, parsed, task = task, preserveSoftBreaks = preserveSoftBreaks)
                index += 1
            }
            item = item.next
        }
    }
}

@Composable
private fun MarkdownListItem(
    item: ListItem,
    marker: String?,
    parsed: ParsedMarkdown,
    task: Boolean? = null,
    preserveSoftBreaks: Boolean = false,
) {
    Row {
        // web: `pl-6` puts the text 24px in; the outside marker (hint
        // colored) ends 12px short of it. Both kinds of marker keep the
        // text on that line, measured on the web's reference page.
        if (task != null) {
            // OEM emoji fonts colorize U+2610/U+2611, so task checkboxes draw
            // as stroke glyphs instead of text markers.
            Icon(
                imageVector = if (task) HapiSquareCheckGlyph else HapiSquareGlyph,
                contentDescription = null,
                modifier = Modifier
                    .width(ListIndent)
                    .padding(end = 6.dp)
                    .size(14.dp),
                tint = MaterialTheme.hapi.hint,
            )
        } else if (marker != null) {
            // A wide marker ("10.") grows leftward, as an outside one does,
            // instead of wrapping inside the slot.
            Box(Modifier.width(ListIndent)) {
                Text(
                    text = marker,
                    style = LocalTextStyle.current,
                    color = MaterialTheme.hapi.hint,
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .wrapContentWidth(unbounded = true, align = Alignment.Start)
                        .padding(end = NumberGap),
                )
            }
        } else {
            // web `list-disc`: a disc a third of an em across, its center a
            // third of an em above the baseline. Drawn on an invisible glyph
            // of the text's own style: the device font's bullet is smaller,
            // and this way the disc follows whatever baseline the text gets.
            val hint = MaterialTheme.hapi.hint
            val style = LocalTextStyle.current
            var line by remember(style) { mutableStateOf<DiscLine?>(null) }
            Text(
                text = "0",
                style = style,
                color = Color.Transparent,
                maxLines = 1,
                softWrap = false,
                onTextLayout = { result ->
                    line = DiscLine(
                        baseline = result.firstBaseline,
                        em = with(result.layoutInput.density) { if (style.fontSize.isSp) style.fontSize.toPx() else 15f },
                    )
                },
                modifier = Modifier
                    .width(ListIndent)
                    .drawBehind {
                        val (baseline, em) = line ?: return@drawBehind
                        drawCircle(
                            color = hint,
                            radius = em * 0.165f,
                            center = Offset(MarkerGap.toPx() - DiscEmRadius * em, baseline - DiscEmLift * em),
                        )
                    },
            )
        }
        Column {
            MarkdownBlockChildren(item, parsed, inListItem = true, preserveSoftBreaks = preserveSoftBreaks)
        }
    }
}

/**
 * A list nested in an item steps in this much further: the parent's marker and
 * the child's disc would otherwise line up on the same column.
 */
private val NestedListInset = 4.dp

/** Web `pl-6` on `ul` / `ol`: where a list item's text starts, at every level. */
private val ListIndent = 24.dp

/** Web: a bullet's right edge sits this far from the item's text. */
private val MarkerGap = 12.dp

/** Web: a number's right edge sits this far from the item's text (measured: "1." ends at 35, the text starts at 40). */
private val NumberGap = 5.dp

/** The first line of an invisible text, as laid out: where its baseline is, in px, and its em. */
private data class DiscLine(val baseline: Float, val em: Float)

/** Web `list-disc`, measured on the 15px face: a 5px disc… */
private const val DiscEmRadius = 0.165f

/** …whose center is 4.9px above the baseline. */
private const val DiscEmLift = 0.327f

@Composable
private fun HtmlBlockFallback(literal: String) {
    Text(
        text = literal.trimEnd('\n'),
        style = LocalTextStyle.current.copy(
            fontFamily = FontFamily.Monospace,
            fontSize = 14.sp,
            lineHeight = 20.sp,
        ),
        color = MaterialTheme.hapi.hint,
    )
}

// ── Table rendering ──────────────────────────────────────────────────────────

private class TableRowModel(val isHeader: Boolean, val cells: List<TableCell>)

/** A table's plate, rounded like the code blocks around it. */
private val TableRadius = 14.dp

/** The hairline between two rows of a table. */
private val TableRuleThickness = 1.dp

@Composable
private fun MarkdownTable(table: TableBlock, parsed: ParsedMarkdown, preserveSoftBreaks: Boolean = false) {
    val colors = MaterialTheme.hapi
    val rows = remember(table) { collectTableRows(table) }
    if (rows.isEmpty()) return
    val columnCount = rows.maxOf { it.cells.size }

    // The table's plate fills the message width, its corners rounded like a code
    // block's, and the grid inside it scrolls sideways when a column is wide.
    // The container's width is read outside the scroller, whose constraints are
    // unbounded; the margins around blocks are the caller's.
    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val fillWidth = maxWidth
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(TableRadius))
                .background(colors.tableBackground)
                .horizontalScroll(rememberScrollState()),
        ) {
            TableGrid(rows, columnCount, colors, parsed, fillWidth = fillWidth, preserveSoftBreaks = preserveSoftBreaks)
        }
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
private fun TableGrid(
    rows: List<TableRowModel>,
    columnCount: Int,
    colors: HapiExtendedColors,
    parsed: ParsedMarkdown,
    fillWidth: Dp,
    preserveSoftBreaks: Boolean = false,
) {
    // A cell is 14/20 in 12dp of side padding and 10 above and below: a little
    // more air than the browser's 8, because a two-line cell on a phone needs it.
    val cellStyle = LocalTextStyle.current.copy(fontSize = 14.sp, lineHeight = 20.sp)
    Layout(
        content = {
            rows.forEachIndexed { r, row ->
                Box(
                    Modifier
                        .layoutId("bg:$r")
                        .background(if (row.isHeader) colors.tableHeaderBackground else colors.tableBackground),
                )
                // A hairline between rows, and a heavier one under the header:
                // without them a wide table's rows are one wall of text.
                if (r < rows.lastIndex) {
                    Box(
                        Modifier
                            .layoutId("rule:$r")
                            .background(if (row.isHeader) colors.divider else colors.divider.copy(alpha = 0.6f)),
                    )
                }
                row.cells.forEachIndexed { c, cell ->
                    val alignment = cell.alignment
                    Box(
                        modifier = Modifier
                            .layoutId("cell:$r:$c")
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        contentAlignment = when (alignment) {
                            TableCell.Alignment.CENTER -> Alignment.TopCenter
                            TableCell.Alignment.RIGHT -> Alignment.TopEnd
                            else -> Alignment.TopStart
                        },
                    ) {
                        MarkdownInlineText(
                            cell,
                            parsed,
                            style = if (row.isHeader) cellStyle.copy(fontWeight = FontWeight.SemiBold) else cellStyle,
                            textAlign = when (alignment) {
                                TableCell.Alignment.CENTER -> TextAlign.Center
                                TableCell.Alignment.RIGHT -> TextAlign.End
                                else -> TextAlign.Start
                            },
                            preserveSoftBreaks = preserveSoftBreaks,
                        )
                    }
                }
            }
        },
    ) { measurables, _ ->
        val cellCap = 320.dp.roundToPx()
        val cells = Array(rows.size) { arrayOfNulls<Measurable>(columnCount) }
        val backgrounds = arrayOfNulls<Measurable>(rows.size)
        val rules = arrayOfNulls<Measurable>(rows.size)
        for (measurable in measurables) {
            val id = measurable.layoutId as String
            val parts = id.split(':')
            when (parts[0]) {
                "bg" -> backgrounds[parts[1].toInt()] = measurable
                "rule" -> rules[parts[1].toInt()] = measurable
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
        var tableWidth = columnWidths.sum()
        // A table narrower than its container stretches to fill it, as a web
        // table does: every column keeps its share of the width.
        val fillWidthPx = fillWidth.roundToPx()
        if (tableWidth in 1 until fillWidthPx) {
            val scale = fillWidthPx.toFloat() / tableWidth
            for (c in 0 until columnCount) columnWidths[c] = (columnWidths[c] * scale).toInt()
            tableWidth = fillWidthPx
        }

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
        val ruleThickness = TableRuleThickness.roundToPx().coerceAtLeast(1)
        val rulePlaceables = Array(rows.size) { r ->
            rules[r]?.measure(Constraints.fixed(tableWidth, ruleThickness))
        }

        val tableHeight = rowHeights.sum()
        layout(tableWidth, tableHeight) {
            var y = 0
            for (r in rows.indices) {
                backgroundPlaceables[r]?.place(0, y)
                rulePlaceables[r]?.place(0, y + rowHeights[r] - ruleThickness)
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

/**
 * A paragraph, heading or cell as one text. Code runs carry the web's box
 * (`.aui-md-code`): 0.38em of padding on either side of the text — two
 * placeholders wide exactly that — and, once the lines are laid out, a
 * rounded fill drawn behind the run, per line.
 *
 * Inline math takes a placeholder too ([InlineMath]), sized by the box the
 * formula reserved; the captured picture is drawn into that box once the lines
 * are laid out, at the surrounding text's baseline. A formula whose renderer
 * produced no ink is never a placeholder at all: it is the raw TeX, in the
 * code-span style, exactly as before P6z.
 */
@Composable
private fun MarkdownInlineText(
    parent: Node,
    parsed: ParsedMarkdown,
    style: TextStyle = LocalTextStyle.current,
    textAlign: TextAlign? = null,
    modifier: Modifier = Modifier,
    preserveSoftBreaks: Boolean = false,
) {
    val handler = rememberUpdatedState(LocalMarkdownLinkHandler.current)
    val colors = MaterialTheme.hapi
    val media = LocalChatMedia.current
    val resolvedStyle = if (textAlign != null) style.copy(textAlign = textAlign) else style
    val density = LocalDensity.current
    val fontSize = resolvedStyle.fontSize
    val emPx = with(density) { if (fontSize.isSp) fontSize.toPx() else 15.dp.toPx() }
    // The formula's own size and color are part of its picture's identity
    // (`InlineMathRequest.key`): a theme flip or a font-scale change renders
    // the formula again instead of reusing a picture drawn for another one.
    val contentColor = LocalContentColor.current.toArgb()
    val fontPx = emPx.roundToInt().coerceAtLeast(8)
    var failedMath by remember(parent) { mutableStateOf(emptySet<String>()) }
    val (annotated, ctx) = remember(parent, colors, handler, media, preserveSoftBreaks, contentColor, fontPx, failedMath) {
        val context = InlineContext(
            colors = colors,
            handler = handler,
            media = media,
            imageOrdinals = parsed.imageOrdinals,
            preserveSoftBreaks = preserveSoftBreaks,
            textColorArgb = contentColor,
            fontPx = fontPx,
            failedMath = failedMath,
        )
        buildAnnotatedString { appendInlineChildren(parent, context, insideLink = false) } to context
    }
    // A search jump's word (web `HappyThread`'s match highlight): painted onto
    // the text this node draws, never onto a run the code renderer owns —
    // those are the runs in [InlineContext.codeRuns], whose spans this string
    // cannot carry. A message whose only hit is inside code therefore paints
    // nothing here, and the located card's own outline stands for it.
    val searchTarget = LocalSearchMatch.current
    val searchColors = MaterialTheme.hapiTokens
    val highlighted = remember(annotated, searchTarget, ctx.codeRuns, searchColors) {
        searchTarget?.takeIf { it.active }?.let { target ->
            highlightSearchMatches(
                source = annotated,
                query = target.query,
                excluded = ctx.codeRuns,
                background = searchColors.searchMatchBg,
                foreground = searchColors.searchMatchFg,
            )
        }
    }
    val rainbow = LocalMarkdownRainbow.current
    val shown = remember(highlighted, annotated, rainbow, ctx.codeRuns, ctx.linkRuns) {
        val base = highlighted?.text ?: annotated
        // Web `LazyRainbowText` (`processChildrenForRainbow`): the prompt's
        // special words come out coloured letter by letter, and nothing the
        // walker drew as a link or a code run is recoloured.
        if (!rainbow) base else withRainbowWords(base, excluded = ctx.codeRuns + ctx.linkRuns)
    }
    val anchor = LocalSearchWordAnchor.current
    if (ctx.codeRuns.isEmpty() && ctx.math.isEmpty() && ctx.images.isEmpty() && (anchor == null || highlighted?.first == null)) {
        // Ordinary styled prose and clickable links need no app-owned text geometry.
        // Keep the original annotations so Compose owns hit targets and accessibility.
        Text(text = shown, style = resolvedStyle, modifier = modifier)
        return
    }
    // The inline formulas of this text: their pictures, and the ones that
    // resolved to nothing. A failure turns its placeholder into raw TeX, which
    // is why the string is rebuilt then (and only then).
    val injectedRenderer = LocalInlineMathRenderer.current
    val appContext = LocalContext.current.applicationContext
    val mathRequests = remember(ctx, contentColor, fontPx) { ctx.math.map { it.request }.distinctBy { it.key } }
    // A paragraph without a formula starts no coroutine: the common case (most
    // text) must not pay for the feature.
    val mathState = if (mathRequests.isEmpty()) {
        null
    } else {
        val renderer = injectedRenderer ?: remember(appContext) { KaTeXInlineMathRenderer(appContext) }
        val prepared by produceState(InlineMathState(), mathRequests, renderer) {
            value = resolveInlineMath(mathRequests, renderer)
        }
        prepared
    }
    if (mathState != null) LaunchedEffect(mathState.failed, failedMath) {
        if (mathState.failed.isNotEmpty() && mathState.failed != failedMath) failedMath = mathState.failed
    }
    val mathBitmaps = mathState?.bitmaps.orEmpty()
    var textCoordinates by remember(annotated) { mutableStateOf<LayoutCoordinates?>(null) }
    val codePads = remember(ctx, fontSize, density) { codePadContent(ctx, fontSize, density) }
    val mathPads = remember(ctx.math, fontSize, density) { inlineMathContent(ctx.math, fontSize) }
    var layoutResult by remember(annotated) { mutableStateOf<TextLayoutResult?>(null) }
    var codeBoxes by remember(annotated) { mutableStateOf(emptyList<CodeBox>()) }
    var mathDraws by remember(annotated) { mutableStateOf(emptyList<MathDraw>()) }
    val boxes = codeBoxes
    val draws = mathDraws
    val drawBehindText = Modifier.drawBehind {
        boxes.forEach { box ->
            drawRoundRect(
                color = colors.inlineCodeBackground,
                topLeft = Offset(box.left, box.top),
                size = Size(box.width, box.height),
                cornerRadius = CornerRadius(CodeRadius.toPx()),
            )
        }
        draws.forEach { draw ->
            drawImage(
                image = draw.image,
                srcOffset = IntOffset.Zero,
                srcSize = IntSize(draw.image.width, draw.image.height),
                dstOffset = IntOffset(draw.left.roundToInt(), draw.top.roundToInt()),
                dstSize = IntSize(draw.width.roundToInt().coerceAtLeast(1), draw.height.roundToInt().coerceAtLeast(1)),
                filterQuality = FilterQuality.High,
            )
        }
    }
    val laidOut: (TextLayoutResult) -> Unit = { result ->
        layoutResult = result
        codeBoxes = ctx.codeRuns.flatMap { run -> codeBoxes(result, run, emPx) }
        // Where the painted word sits, in root coordinates: what the transcript
        // scrolls into view (`LocalSearchWordAnchor`).
        val first = highlighted?.first
        val coordinates = textCoordinates
        if (anchor != null && first != null && coordinates != null && coordinates.isAttached) {
            anchor(coordinates.positionInRoot().y + result.getBoundingBox(first.first).top)
        }
    }
    // The formulas' pictures are placed from the lines the text settled on, and
    // again whenever a capture lands: a picture that arrives after the layout is
    // drawn into the box the run already reserved, so nothing reflows and the
    // words after the formula never move.
    if (ctx.math.isNotEmpty()) LaunchedEffect(layoutResult, mathBitmaps, ctx.math, emPx) {
        val result = layoutResult ?: return@LaunchedEffect
        mathDraws = ctx.math.mapNotNull { math ->
            val image = mathBitmaps[math.request.key] ?: return@mapNotNull null
            if (math.run.isEmpty()) return@mapNotNull null
            val line = result.getLineForOffset(math.run.first)
            val baseline = result.getLineBaseline(line)
            val left = result.getBoundingBox(math.run.first).left
            MathDraw(
                image = image,
                left = left,
                top = baseline - math.box.ascentEm * emPx,
                width = math.box.widthEm * emPx,
                height = math.box.heightEm * emPx,
            )
        }
    }
    // The anchor needs both halves — where the lines are, and where the text
    // sits on screen — and they arrive in that order (layout, then placement),
    // so the report waits for the pair instead of hoping for a second layout.
    if (anchor != null && highlighted?.first != null) LaunchedEffect(highlighted.first, layoutResult, textCoordinates, anchor) {
        val first = highlighted?.first ?: return@LaunchedEffect
        val result = layoutResult ?: return@LaunchedEffect
        val placed = textCoordinates ?: return@LaunchedEffect
        if (placed.isAttached) anchor(placed.positionInRoot().y + result.getBoundingBox(first.first).top)
    }
    // The caller's modifier carries what the block is (a heading), the drawn boxes its look.
    val textModifier = modifier
        .then(drawBehindText)
        .then(if (anchor == null) Modifier else Modifier.onGloballyPositioned { textCoordinates = it })
    val pads = if (mathPads.isEmpty()) codePads else codePads + mathPads
    if (ctx.images.isEmpty()) {
        Text(
            text = shown,
            style = resolvedStyle,
            inlineContent = pads,
            onTextLayout = laidOut,
            modifier = textModifier,
        )
        return
    }
    // Inline image placeholders adapt to the measured column width (web
    // `max-w-full`); the subcompose only exists for image-bearing spans. The
    // shapes are read once, when the placeholders are built: a picture this
    // process already decoded reserves its own aspect, everything else the 3:4
    // default, and the boxes never move under the reader afterwards.
    val imageAspects = LocalMarkdownImageAspects.current
    BoxWithConstraints {
        val imageContent = remember(ctx.images, maxWidth, density, media) {
            markdownImageInlineContent(ctx.images, maxWidth, density, media, imageAspects)
        }
        Text(
            text = shown,
            style = resolvedStyle,
            inlineContent = pads + imageContent,
            onTextLayout = laidOut,
            modifier = textModifier,
        )
    }
}

/** Web `LazyRainbowText`'s special words, as a switch the markdown walker reads (P6z). */
internal val LocalMarkdownRainbow = staticCompositionLocalOf { false }

/** A formula's picture, and the box on the text it is drawn into. */
private class MathDraw(
    val image: ImageBitmap,
    val left: Float,
    val top: Float,
    val width: Float,
    val height: Float,
)

/**
 * The placeholder every inline formula takes: the size it reserved (in em of
 * the surrounding text), sitting on the text's baseline. Nothing is composed
 * inside it — the picture is drawn by the text itself, at the baseline the
 * layout settled on ([MathDraw]).
 */
private fun inlineMathContent(
    math: List<InlineMathPlaceholder>,
    fontSize: TextUnit,
): Map<String, InlineTextContent> {
    if (math.isEmpty()) return emptyMap()
    val em = if (fontSize.isSp) fontSize else 15.sp
    return math.associate { formula ->
        formula.id to InlineTextContent(
            Placeholder(
                width = em * formula.box.widthEm,
                // The room the formula needs *above* the baseline, which is what
                // the line must grow for. Its descenders ride in the descent the
                // font's line height already leaves under every line.
                height = em * formula.box.ascentEm,
                placeholderVerticalAlign = PlaceholderVerticalAlign.AboveBaseline,
            ),
        ) { }
    }
}

/** Web `px-[0.38em]` around a code run's text: a placeholder of that width on either side. */
private fun codePadContent(ctx: InlineContext, fontSize: TextUnit, density: Density): Map<String, InlineTextContent> {
    if (ctx.codeRuns.isEmpty()) return emptyMap()
    val width = with(density) { (if (fontSize.isSp) fontSize.toPx() else 15.dp.toPx()) * CODE_PAD_EM }.let { px ->
        with(density) { px.toSp() }
    }
    // Nothing to compose inside it: the placeholder is only the room the padding takes.
    val pad = InlineTextContent(
        Placeholder(width = width, height = 0.sp, placeholderVerticalAlign = PlaceholderVerticalAlign.TextTop),
    ) { }
    return mapOf(CODE_PAD_ID to pad)
}

/** A code run's box on one line of text, in the text's own coordinates. */
private data class CodeBox(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    val width: Float get() = right - left
    val height: Float get() = bottom - top
}

/** Measured on the web at the 15px chat size: the box runs 14.8px above its line's baseline and 5.9px under it. */
private const val CODE_BOX_ABOVE = 0.987f
private const val CODE_BOX_BELOW = 0.393f

/** `px-[0.38em]`. */
private const val CODE_PAD_EM = 0.38f

/** `rounded-md`. */
private val CodeRadius = 6.dp

private const val CODE_PAD_ID = "hapi-md-code-pad"
private const val CODE_PAD_TEXT = "\uFFFC"

private fun codeBoxes(result: TextLayoutResult, run: IntRange, emPx: Float): List<CodeBox> {
    val first = result.getLineForOffset(run.first)
    val last = result.getLineForOffset(maxOf(run.last - 1, run.first))
    return (first..last).map { line ->
        val baseline = result.getLineBaseline(line)
        val left = if (line == first) result.getBoundingBox(run.first).left else result.getLineLeft(line)
        val right = if (line == last) result.getBoundingBox(run.last - 1).right else result.getLineRight(line)
        CodeBox(left, baseline - emPx * CODE_BOX_ABOVE, right, baseline + emPx * CODE_BOX_BELOW)
    }
}

/** The web's code box: the run between its two pads, recorded to be drawn once laid out. */
private fun AnnotatedString.Builder.appendCodeRun(ctx: InlineContext, content: AnnotatedString.Builder.() -> Unit) {
    val start = length
    appendInlineContent(CODE_PAD_ID, CODE_PAD_TEXT)
    content()
    appendInlineContent(CODE_PAD_ID, CODE_PAD_TEXT)
    ctx.codeRuns += start until length
}

/** A link never captures a parsed document or its mutable inline builder. */
internal sealed interface MarkdownInlineAction {
    data class File(val path: String, val line: Int?) : MarkdownInlineAction
    data class Session(val id: String) : MarkdownInlineAction
    data class Page(val route: String) : MarkdownInlineAction
    data class Url(val url: String, val decision: HrefDecision) : MarkdownInlineAction
}

/** Equal route + same owner compare equally across AST revisions; taps use the current host handler. */
internal data class MarkdownInlineListener(
    private val handler: State<MarkdownLinkHandler>,
    private val action: MarkdownInlineAction,
) : LinkInteractionListener {
    override fun onClick(link: LinkAnnotation) {
        val current = handler.value
        when (val target = action) {
            is MarkdownInlineAction.File -> current.onFilePath(target.path, target.line)
            is MarkdownInlineAction.Session -> current.onSessionReference(target.id)
            is MarkdownInlineAction.Page -> current.onSpaRoute(target.route)
            is MarkdownInlineAction.Url -> current.onUrl(target.url, target.decision)
        }
    }
}

private class InlineContext(
    val colors: HapiExtendedColors,
    val handler: State<MarkdownLinkHandler>,
    val media: ChatMedia,
    /** Document-order ordinal per image node ([ParsedMarkdown.imageOrdinals]). */
    val imageOrdinals: Map<Image, Int> = emptyMap(),
    /** Web `remarkBreaks`: a single newline is a line break, not a space (user prompts). */
    val preserveSoftBreaks: Boolean = false,
    /** The color inline formulas are drawn in (KaTeX `currentColor`). */
    val textColorArgb: Int = 0,
    /** The body size in physical pixels: the size a formula's picture is captured at. */
    val fontPx: Int = 15,
    /** Formulas whose picture could not be produced: they print their TeX instead. */
    val failedMath: Set<String> = emptySet(),
) {
    /** Inline image specs in document order (ordinal = placeholder key suffix). */
    val images: MutableList<MarkdownInlineImageSpec> = mutableListOf()

    /** Counts every Image node seen here, whether it renders or degrades (stable fallback ids). */
    var imageOrdinal: Int = 0
        private set

    fun nextImageOrdinal(): Int = imageOrdinal++

    /** The image's handle: the document-wide ordinal, else this run's own count. */
    fun ordinalOf(node: Image): Int = imageOrdinals[node] ?: nextImageOrdinal()

    /**
     * A link reads as a link at a glance: the theme's link colour, semibold (a
     * CJK glyph at Medium is indistinguishable from the text around it), and
     * underlined — colour alone is not enough for a reader with a colour vision
     * deficiency, and the underline is also what a tap target looks like.
     */
    val linkStyles = TextLinkStyles(
        style = SpanStyle(
            color = colors.link,
            fontWeight = FontWeight.SemiBold,
            textDecoration = TextDecoration.Underline,
        ),
    )
    // Web `.aui-md-code`: monospace at 0.88em in the code foreground; its
    // background is the box drawn around the run ([appendCodeRun]).
    val codeSpanStyle = SpanStyle(
        fontFamily = FontFamily.Monospace,
        fontSize = 0.88.em,
        color = colors.inlineCodeForeground,
    )

    /** The runs drawn as code boxes: [start, end) in the built string, their two pads included. */
    val codeRuns = mutableListOf<IntRange>()

    /** The runs that are links: never recoloured by the prompt's rainbow (web keeps them out of it too). */
    val linkRuns = mutableListOf<IntRange>()

    /** The inline formulas of this text, in document order. */
    val math = mutableListOf<InlineMathPlaceholder>()

    /**
     * Record a formula's placeholder for [latex]; null when its picture is
     * known to fail, in which case the caller prints the raw TeX instead.
     */
    fun placeholderFor(latex: String): InlineMathPlaceholder? {
        val request = InlineMathRequest(latex = latex, textColorArgb = textColorArgb, fontPx = fontPx)
        if (request.key in failedMath) return null
        val placeholder = InlineMathPlaceholder(
            id = "$MATH_PLACEHOLDER_PREFIX${math.size}",
            box = InlineMathMetrics.exact(latex) ?: reserveInlineMathBox(latex),
            request = request,
        )
        math += placeholder
        return placeholder
    }
}

/** One inline formula in a text run: its identity, the box it reserved, and the run it took. */
internal class InlineMathPlaceholder(
    val id: String,
    val box: InlineMathBox,
    val request: InlineMathRequest,
) {
    /** [start, end) of the placeholder in the built string; empty until appended. */
    var run: IntRange = IntRange.EMPTY
}

private const val MATH_PLACEHOLDER_PREFIX = "hapi-md-math-"

private fun AnnotatedString.Builder.appendInlineChildren(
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
        // Web `remarkBreaks` (user prompts): a single newline is a line break;
        // everywhere else it collapses to a space, as GFM reads it.
        is SoftLineBreak -> append(if (ctx.preserveSoftBreaks) '\n' else ' ')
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
        is MathInlineNode -> appendInlineMath(node.latex, ctx)
        is MathBlockNode -> appendMathLiteral(node.latex, ctx)
        else -> appendInlineChildren(node, ctx, insideLink)
    }
}

/**
 * Inline math (P6z): `$…$`, `\(…\)` and mid-paragraph `$$…$$` take a
 * placeholder the run reserves ([InlineMath]) and a KaTeX picture drawn into
 * it — the same offline capture that draws display math. A formula the
 * renderer could not draw ([InlineContext.placeholderFor] answering null) is
 * the raw TeX in the code-span style instead, which is also how a display
 * formula that could not be hoisted out of its paragraph is drawn
 * ([appendMathLiteral]).
 */
private fun AnnotatedString.Builder.appendInlineMath(latex: String, ctx: InlineContext) {
    val placeholder = ctx.placeholderFor(latex) ?: return appendMathLiteral(latex, ctx)
    val start = length
    // The TeX is the placeholder's own text: a copy, a share card and a search
    // all read the formula as its source, which is what a formula *is*.
    appendInlineContent(placeholder.id, latex)
    placeholder.run = start until length
}

/** The raw TeX of a formula, in the code-span style (web's `katex` fallback look). */
private fun AnnotatedString.Builder.appendMathLiteral(latex: String, ctx: InlineContext) {
    appendCodeRun(ctx) { withStyle(ctx.codeSpanStyle) { append(latex) } }
}

/**
 * One link plain prose carries, in the order the web's text-node plugins would
 * have made it: the non-http(s) URI pass runs first, then bare session
 * citations, then workspace file paths (`markdown-text.tsx`'s `MARKDOWN_PLUGINS`
 * order). Each pass sees the text the earlier ones left, so a later pass never
 * rewrites a span an earlier one already turned into a link — which is what
 * [proseLinks] reproduces by position instead of by re-parsing.
 */
internal sealed interface ProseLink {
    /** The whole match: the link's own text plus any stripped trailing punctuation. */
    val range: IntRange

    /** A bare `scheme://…` URI (web `remark-non-https-autolink`). */
    data class Uri(
        override val range: IntRange,
        val url: String,
        val trailing: String,
    ) : ProseLink

    /** A bare `/sessions/<id>` citation (web `remark-session-path-links`). */
    data class Session(
        override val range: IntRange,
        val sessionId: String,
        val display: String,
    ) : ProseLink

    /** A workspace file citation (web `remark-file-path-links`). */
    data class File(val link: MarkdownTransforms.FilePathLink) : ProseLink {
        override val range: IntRange get() = link.range
    }
}

/** Two half-open ranges share a character. */
private fun IntRange.intersects(other: IntRange): Boolean = first <= other.last && other.first <= last

/**
 * The links in one paragraph-level text run, left to right, in the web's
 * plugin order. Every detector is run over the same literal and the later ones
 * drop a span the earlier ones already claimed, exactly as sequential tree
 * transforms would have: `vscode://file/src/a.ts` is one URI link (its
 * `src/a.ts` tail is no file citation), and `/sessions/<id>` keeps its id out
 * of the file-path pass.
 */
internal fun proseLinks(text: String): List<ProseLink> {
    val uris = MarkdownTransforms.detectNonHttpsUris(text)
    val citations = SessionPathLinks.detectBareSessionCitations(text)
        .filter { citation -> uris.none { it.range.intersects(citation.range) } }
    val files = MarkdownTransforms.detectFilePathLinks(text)
        .filter { file ->
            uris.none { it.range.intersects(file.range) } && citations.none { it.range.intersects(file.range) }
        }
    // Each detector answers in document order; the stable sort keeps the
    // plugin order for the (impossible after the filters) same-start case.
    return (uris.map { ProseLink.Uri(it.range, it.url, it.trailing) } +
        citations.map { ProseLink.Session(it.range, it.sessionId, it.display) } +
        files.map { ProseLink.File(it) })
        .sortedBy { it.range.first }
}

/**
 * Plain prose: autolink bare non-http(s) URIs, bare session citations and
 * workspace file citations, in the web's plugin order (see [proseLinks]).
 * A URI goes through [HrefPolicy] like any other link — `vscode://` and
 * `obsidian://` are `ConfirmFirst` schemes, so the host asks before it hands
 * them to the system.
 */
private fun AnnotatedString.Builder.appendTextWithFilePaths(literal: String, ctx: InlineContext) {
    val links = proseLinks(literal)
    if (links.isEmpty()) {
        append(literal)
        return
    }
    var cursor = 0
    for (link in links) {
        if (link.range.first < cursor) continue
        if (link.range.first > cursor) append(literal.substring(cursor, link.range.first))
        when (link) {
            is ProseLink.Uri -> {
                // Autolink style: the URI is the link's text as well.
                appendClassifiedLink(link.url, ctx) { append(link.url) }
                if (link.trailing.isNotEmpty()) append(link.trailing)
            }
            is ProseLink.Session -> appendSessionLink(link.sessionId, link.display, ctx)
            is ProseLink.File -> appendFilePathLink(
                display = link.link.display,
                path = link.link.path,
                line = link.link.line,
                ctx = ctx,
                monospace = false,
            )
        }
        cursor = link.range.last + 1
    }
    if (cursor < literal.length) append(literal.substring(cursor))
}

private fun AnnotatedString.Builder.appendFilePathLink(
    display: String,
    path: String,
    line: Int?,
    ctx: InlineContext,
    monospace: Boolean,
) {
    val listener = MarkdownInlineListener(ctx.handler, MarkdownInlineAction.File(path, line))
    if (monospace) {
        // A path in backticks keeps the web's code box around the linked text.
        appendCodeRun(ctx) {
            withLink(LinkAnnotation.Clickable("hapi-file:$path", ctx.linkStyles, listener)) {
                withStyle(ctx.codeSpanStyle.copy(color = ctx.colors.link)) { append(display) }
            }
        }
    } else {
        appendLinkSpan(ctx) {
            withLink(LinkAnnotation.Clickable("hapi-file:$path", ctx.linkStyles, listener)) { append(display) }
        }
    }
}

/**
 * Append [block] as a link run: the range is remembered so the prompt's rainbow
 * leaves linked text alone (web `processChildrenForRainbow` only colours string
 * children, never the `<a>`s the plugins made).
 */
private fun AnnotatedString.Builder.appendLinkSpan(ctx: InlineContext, block: AnnotatedString.Builder.() -> Unit) {
    val start = length
    block()
    if (length > start) ctx.linkRuns += start until length
}

/** A `/sessions/<id>` citation: ordinary link text opening that session's chat. */
private fun AnnotatedString.Builder.appendSessionLink(sessionId: String, display: String, ctx: InlineContext) {
    val listener = MarkdownInlineListener(ctx.handler, MarkdownInlineAction.Session(sessionId))
    appendLinkSpan(ctx) {
        withLink(LinkAnnotation.Clickable("hapi-session:$sessionId", ctx.linkStyles, listener)) {
            append(display)
        }
    }
}

/** Inline code: whole-value file paths become links, everything else is a code span. */
private fun AnnotatedString.Builder.appendInlineCode(literal: String, ctx: InlineContext, insideLink: Boolean) {
    val whole = if (insideLink) null else MarkdownTransforms.matchWholeFilePath(literal)
    if (whole != null) {
        appendFilePathLink(whole.display, whole.path, whole.line, ctx, monospace = true)
    } else {
        appendCodeRun(ctx) { withStyle(ctx.codeSpanStyle) { append(literal) } }
    }
}

private fun AnnotatedString.Builder.appendLink(node: Link, ctx: InlineContext) {
    val destination = node.destination.orEmpty()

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

    // Explicit [label](relative/file.ext) → session file viewer.
    val filePath = MarkdownTransforms.rewriteExplicitLinkTarget(destination)
    if (filePath != null) {
        val listener = MarkdownInlineListener(ctx.handler, MarkdownInlineAction.File(filePath, null))
        appendLinkSpan(ctx) {
            withLink(LinkAnnotation.Clickable("hapi-file:$filePath", ctx.linkStyles, listener)) {
                appendInlineChildren(node, ctx, insideLink = true)
            }
        }
        return
    }

    // Explicit [title](/sessions/<id>) → the cited session's chat (web A()
    // order: file first, session second).
    val citedSession = SessionPathLinks.parseSessionPathHref(destination)
    if (citedSession != null) {
        val listener = MarkdownInlineListener(ctx.handler, MarkdownInlineAction.Session(citedSession))
        appendLinkSpan(ctx) {
            withLink(LinkAnnotation.Clickable("hapi-session:$citedSession", ctx.linkStyles, listener)) {
                appendInlineChildren(node, ctx, insideLink = true)
            }
        }
        return
    }

    appendClassifiedLink(destination, ctx) { appendInlineChildren(node, ctx, insideLink = true) }
}

/**
 * Apply [HrefPolicy]: blocked → inert hint text; a known in-app page → a link
 * that asks the host to navigate there; otherwise clickable via the handler.
 */
private fun AnnotatedString.Builder.appendClassifiedLink(
    url: String,
    ctx: InlineContext,
    content: AnnotatedString.Builder.() -> Unit,
) {
    when (val decision = HrefPolicy.classify(url)) {
        is HrefDecision.Blocked -> withStyle(SpanStyle(color = ctx.colors.hint)) { content() }
        is HrefDecision.Navigate -> {
            // Web `A()`: the router's own path — here the app's route, which the
            // host pushes exactly as a session citation pushes its chat.
            val listener = MarkdownInlineListener(ctx.handler, MarkdownInlineAction.Page(decision.target))
            appendLinkSpan(ctx) {
                withLink(LinkAnnotation.Clickable("hapi-spa:${decision.target}", ctx.linkStyles, listener)) { content() }
            }
        }
        else -> {
            val listener = MarkdownInlineListener(ctx.handler, MarkdownInlineAction.Url(url, decision))
            appendLinkSpan(ctx) {
                withLink(LinkAnnotation.Clickable("url:$url", ctx.linkStyles, listener)) { content() }
            }
        }
    }
}

/**
 * Inline image: real render via AnnotatedString inlineContent when the src is
 * loadable ([markdownInlineImageSpec]); otherwise the classified-link fallback
 * below. Placeholder ids are unique per span (document order ordinal) and
 * stable across recompositions (same parse + media → same ids).
 *
 * With the chat's workspace reader wired, a relative src naming a workspace
 * image becomes a workspace spec: the placeholder reads that file itself, so a
 * markdown `![](shots/bug.png)` renders even though the hub has no route for
 * the bare path (web `ChatMarkdownImage`).
 */
private fun AnnotatedString.Builder.appendImage(node: Image, ctx: InlineContext) {
    val ordinal = ctx.ordinalOf(node)
    val spec = markdownInlineImageSpec(
        destination = node.destination.orEmpty(),
        alt = imageAltText(node),
        ordinal = ordinal,
        hubMediaUrl = ctx.media.hubMediaUrl,
        hasAuthedLoader = ctx.media.imageLoader != null,
        hasWorkspaceReader = ctx.media.readWorkspaceImageContent != null,
    )
    if (spec == null) {
        appendImageFallback(node, ctx)
        return
    }
    ctx.images += spec
    appendInlineContent(spec.id, spec.alt.ifBlank { INLINE_IMAGE_ALT_FALLBACK })
}

/**
 * Degradation path: destination as a classified link with the alt text as the
 * label. Reached for denied srcs (web strips `data:` etc.), unrenderable
 * schemes, and relative srcs without the authed hub loader (previews, tests).
 */
private fun AnnotatedString.Builder.appendImageFallback(node: Image, ctx: InlineContext) {
    val destination = node.destination.orEmpty()
    appendClassifiedLink(destination, ctx) {
        if (node.firstChild != null) appendInlineChildren(node, ctx, insideLink = true) else append(destination)
    }
}
