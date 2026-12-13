package app.hapi.companion.feature.chat.blocks

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.TextButton
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.components.FullTextAction
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.key
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.R
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.chat.MessagePageBudget
import app.hapi.companion.feature.chat.TextBudget
import app.hapi.companion.feature.chat.ToolPageBudget
import app.hapi.companion.feature.chat.firstSearchMatchOffset
import app.hapi.companion.feature.chat.readTextPage
import app.hapi.companion.feature.chat.textPageEnd
import app.hapi.companion.ui.markdown.LocalMarkdownStreaming
import app.hapi.companion.ui.markdown.Markdown
import app.hapi.companion.ui.markdown.MarkdownDocument
import app.hapi.companion.ui.markdown.MarkdownMetrics
import app.hapi.companion.ui.markdown.MarkdownStreaming
import app.hapi.companion.ui.markdown.headingMetrics
import app.hapi.companion.ui.markdown.rememberMarkdownDocument
import app.hapi.protocol.markdown.MarkdownTransforms
import app.hapi.protocol.markdown.MathBlockNode
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.Heading
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.ThematicBreak
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.NotifySummary
import app.hapi.protocol.chat.NotifySummaryParser
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import app.hapi.companion.ui.theme.LocalHapiTypeStyles
import app.hapi.companion.feature.chat.SearchMatchTarget
import app.hapi.companion.feature.chat.searchMatchRanges
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

// ── the transcript's tail, and a search jump's word ─────────────────────────

/**
 * Block ids the agent is still writing — the transcript's live tail (web
 * `reasoning.tsx` `status.type === 'running'`). The transcript names the
 * assistant's trailing reasoning part here while its turn is on; nothing is
 * listed once the turn ends.
 *
 * A *dynamic* local, not a static one, and deliberately: a static local has no
 * readers, so every change of its value invalidates the whole subtree under the
 * provider — and this value moves with every streamed block of a running turn,
 * which would recompose every row of the thread (the reader's long, scrolled
 * conversation included) on each update. Dynamically, only the blocks that ask
 * are recomposed, and only when the set they ask about actually differs.
 */
internal val LocalStreamingBlocks = compositionLocalOf<Set<String>> { emptySet() }

/**
 * The word a search jump carried and where it first hits the located message
 * (web `HappyThread` `searchTarget`). Provided for that one card only; every
 * other block reads null and draws its text as it always does.
 */
internal val LocalSearchMatch = staticCompositionLocalOf<SearchMatchTarget?> { null }

/**
 * Where the painted word landed, in root coordinates: the transcript scrolls
 * the match into view (`scrollIntoView` there). Null when nobody listens.
 */
internal val LocalSearchWordAnchor = staticCompositionLocalOf<((yInRoot: Float) -> Unit)?> { null }

/** The text with the search runs, and the first run (what a reader is scrolled to). */
internal data class HighlightedText(val text: AnnotatedString, val first: IntRange)

/**
 * Web `HappyThread`'s match highlight: every occurrence of [query] painted on
 * the search background. Occurrences inside [excluded] — text drawn by the
 * code renderer, which cannot carry a span here — are left alone, so a hit
 * that only lands in a code fence paints nothing and the located card's own
 * outline says where it is.
 */
internal fun highlightSearchMatches(
    source: AnnotatedString,
    query: String,
    excluded: List<IntRange>,
    background: Color,
    foreground: Color?,
): HighlightedText? {
    val ranges = searchMatchRanges(source.text, query, excluded)
    if (ranges.isEmpty()) return null
    val style = SpanStyle(background = background, color = foreground ?: Color.Unspecified)
    val painted = buildAnnotatedString {
        append(source)
        ranges.forEach { range -> addStyle(style, range.first, range.last + 1) }
    }
    return HighlightedText(painted, ranges.first())
}

/** Web `ShimmerDot`: the pulse beside "Reasoning" while its part is still being written. */
@Composable
internal fun StreamingPulseDot(modifier: Modifier = Modifier, tint: Color) {
    val transition = rememberInfiniteTransition(label = "reasoning-pulse")
    val alpha by transition.animateFloat(
        initialValue = 1f,
        targetValue = 0.2f,
        animationSpec = infiniteRepeatable(tween(durationMillis = 900), RepeatMode.Reverse),
        label = "reasoning-pulse-alpha",
    )
    Box(modifier.size(6.dp).clip(CircleShape).background(tint.copy(alpha = alpha)).testTag("reasoning-streaming"))
}

/**
 * One piece of a message (P7b): a block the agent has finished — parsed once and
 * left alone while tokens arrive — or, when [isTail], the text it is still
 * writing. A piece's place in the message is its index, which is what the row's
 * test tags and the seam spacers are keyed by.
 */
internal data class ProseChunk(val text: String, val isTail: Boolean)

/** Immutable view over the completed paragraphs and at most one live tail. */
internal class StreamingProsePlan internal constructor(
    val completed: List<ProseChunk>,
    val tail: ProseChunk?,
) : AbstractList<ProseChunk>(), RandomAccess {
    override val size: Int get() = completed.size + if (tail == null) 0 else 1

    override fun get(index: Int): ProseChunk = when {
        index == completed.size && tail != null -> tail
        else -> completed[index]
    }
}

/**
 * An append-only update rescans the previous live tail plus new text. Its plan
 * shares the immutable completed paragraph list instead of copying that list on
 * every token. Only completing a new paragraph replaces the prefix.
 */
internal class StreamingProseChunksCache {
    private var source = ""
    private var plan = whole("")
    private var hasReferenceDefinition = false
    private var wasStreaming = false

    fun update(text: String, streaming: Boolean): StreamingProsePlan {
        if (text == source && streaming == wasStreaming) return plan
        val appended = streaming && wasStreaming && text.startsWith(source)
        val oldTail = plan.tail?.text.orEmpty()
        val next = when {
            !streaming || text.isEmpty() -> {
                hasReferenceDefinition = false
                whole(text)
            }
            // The definition matcher has no end anchor: appending never invalidates a known match.
            appended && hasReferenceDefinition -> whole(text)
            appended && oldTail.isNotEmpty() && oldTail.first() !in "\r\n" -> append(text, oldTail)
            else -> {
                hasReferenceDefinition = MarkdownTransforms.hasReferenceDefinitionLine(text)
                if (hasReferenceDefinition) whole(text)
                else project(text, emptyList(), MarkdownTransforms.splitStreamingMarkdownBlocks(text))
            }
        }
        source = text
        wasStreaming = streaming
        plan = next
        return next
    }

    private fun append(text: String, oldTail: String): StreamingProsePlan {
        val delta = text.substring(source.length)
        val referenceCandidate = delta.contains("]:") || (source.endsWith(']') && delta.startsWith(':'))
        if (referenceCandidate && MarkdownTransforms.hasReferenceDefinitionLine(text)) {
            hasReferenceDefinition = true
            return whole(text)
        }
        return project(text, plan.completed, MarkdownTransforms.splitStreamingMarkdownBlocks(oldTail + delta))
    }

    private fun project(
        text: String,
        prefix: List<ProseChunk>,
        split: MarkdownTransforms.StreamingMarkdownBlocks,
    ): StreamingProsePlan {
        if (prefix.isEmpty() && split.completedBlocks.isEmpty()) return whole(text)
        val completed = if (split.completedBlocks.isEmpty()) prefix else buildList(prefix.size + split.completedBlocks.size) {
            addAll(prefix)
            split.completedBlocks.forEach { add(ProseChunk(it, isTail = false)) }
        }
        return StreamingProsePlan(completed, split.tailBlock.takeIf { it.isNotEmpty() }?.let { ProseChunk(it, isTail = true) })
    }

    private fun whole(text: String) = StreamingProsePlan(emptyList(), ProseChunk(text, isTail = true))
}

/**
 * The pieces a message is drawn as (web `splitStreamingMarkdownBlocks` +
 * `MarkdownText`'s `useStreamingBlocks`).
 *
 * A settled message is one piece: nothing is live, and a single parse owns the
 * whole document (reference definitions resolve across it, and there is nothing
 * to re-parse). A message the agent is still writing is cut at its blank lines
 * (see [MarkdownTransforms.splitStreamingMarkdownBlocks]) so every finished
 * block can be parsed once and only the tail is re-parsed per token. Two
 * exceptions fall back to the single piece, both for correctness rather than
 * speed: a document carrying a link reference definition (which resolves
 * document-wide) and a document with no finished block to hoist yet.
 */
internal fun streamingProseChunks(text: String, streaming: Boolean): List<ProseChunk> {
    val whole = listOf(ProseChunk(text, isTail = true))
    if (!streaming || text.isEmpty()) return whole
    val split = MarkdownTransforms.splitStreamingMarkdownBlocks(text)
    if (split.completedBlocks.isEmpty() || MarkdownTransforms.hasReferenceDefinitionLine(text)) return whole
    val chunks = split.completedBlocks.map { ProseChunk(it, isTail = false) }.toMutableList()
    if (split.tailBlock.isNotEmpty()) chunks += ProseChunk(split.tailBlock, isTail = true)
    return chunks
}

/**
 * Assistant prose: full-width markdown (strips/renders AGENT_NOTIFY_SUMMARY per hub setting).
 *
 * While the agent is still writing this part, the prose is drawn as its finished
 * blocks plus the live tail (P7b): a chat message that grows one token at a time
 * would otherwise re-parse every paragraph it has already written, on every
 * token. What must not change is what the reader sees — the thread's scroll
 * anchor (the transcript row is still this block, one LazyColumn item, with one
 * height), the selection (one [SelectionContainer] still wraps every chunk, so a
 * drag across a block boundary is one selection), and the blank line between two
 * blocks (see [streamingSeamGap], since the split takes the separator with it).
 */
@Composable
fun AgentTextBlockView(block: AgentTextBlock, modifier: Modifier = Modifier) {
    val showSummary = LocalChatInteractions.current?.showSessionSummaryInChat == true
    val prose = remember(block.text, showSummary) {
        NotifySummaryParser.displayProse(block.text, includeSummary = showSummary)
    }
    val displayMarkdown = prose.visibleText
    val footerSummary = prose.summary
    // A part the agent is still writing (P7a): the markdown pass holds a mermaid
    // fence whose closer has not arrived at its source instead of asking mermaid
    // to parse half a diagram (web `MermaidStreamingContext`).
    val streaming = block.id in LocalStreamingBlocks.current
    // A settled document past every reading budget of the page kind is a
    // document, not a bubble: it pages (see [AgentProsePages]). Live text
    // never folds — the transcript's tail follows the words as they arrive.
    val folded = !streaming && remember(displayMarkdown) { !fitsAgentProseInline(displayMarkdown) }
    // The folded document is never split into streaming pieces: building
    // chunks the pager will not draw would only walk the whole text for
    // nothing.
    val chunks = if (folded) emptyList() else {
        // Leaving composition also releases the old streaming prefix once a long row folds.
        val chunkCache = remember(block.id) { StreamingProseChunksCache() }
        chunkCache.update(displayMarkdown, streaming)
    }
    // The tail's own fence state: a live fence waits for its closer, and a fence
    // that is already closed (a finished block) draws as it always does.
    val tailChunk = chunks.lastOrNull()?.takeIf { it.isTail }
    val unclosedFence = remember(tailChunk?.text, streaming) {
        streaming && tailChunk != null && MarkdownTransforms.hasUnclosedTrailingFence(tailChunk.text)
    }
    Column(modifier = modifier.fillMaxWidth()) {
        if (displayMarkdown.isNotEmpty() || footerSummary == null) {
            if (folded) {
                // The reader's to page through, select and copy a part at a
                // time (the whole original stays under the pager: its
                // [FullTextAction] copies it, the parts walk it, and a search
                // jump opens the part its word starts on).
                AgentProsePages(displayMarkdown, block.id)
            } else {
                // The assistant's prose is the reader's to select and copy in part
                // (web `markdown-text`, an ordinary selectable body): links keep
                // their own taps inside it, and nothing outside it is wrapped.
                SelectionContainer(modifier = Modifier.testTag("agent-text-selectable")) {
                    Column(Modifier.fillMaxWidth()) {
                        var previousEnd: Node? = null
                        chunks.forEachIndexed { index, chunk ->
                            val above = previousEnd
                            previousEnd = key(index) {
                                val live = streaming && chunk.isTail
                                val parsed = rememberMarkdownDocument(chunk.text, streamingNow = live)
                                // A cold row draws source as a paragraph. Once the queued tree arrives,
                                // both spacing and body use that same visible tree in the same composition.
                                val fallback = UnparsedProseEdge.takeIf { parsed == null && chunk.text.isNotBlank() }
                                val below = parsed?.document?.firstChild ?: fallback
                                if (index > 0) {
                                    val gap = remember(above, below) { streamingBlockGap(above, below) }
                                    Spacer(Modifier.height(gap).fillMaxWidth().testTag("agent-text-seam-$index"))
                                }
                                CompositionLocalProvider(
                                    LocalMarkdownStreaming provides MarkdownStreaming(live, unclosedFence && chunk.isTail),
                                ) {
                                    MarkdownDocument(
                                        text = chunk.text,
                                        parsed = parsed,
                                        modifier = Modifier.fillMaxWidth()
                                            .testTag(if (chunk.isTail) "agent-text-tail" else "agent-text-block-$index"),
                                    )
                                }
                                parsed?.document?.lastChild ?: fallback
                            }
                        }
                    }
                }
            }
        }
        footerSummary?.let { summary ->
            NotifySummaryFooter(summary = summary)
        }
    }
}

// ── a document-sized message, paged ─────────────────────────────────────────

/**
 * Whether a settled agent document still renders inline, as it always has.
 *
 * The ceiling is the reader's own biggest page ([ToolPageBudget], 20,000
 * characters / 400 lines — the budget a whole tool body may fill): under it
 * nothing changes for the messages a conversation actually carries. Past it
 * the document pages, because the alternative is the markdown pass's
 * plain-text stand-in — a source the render cache cannot parse (or has not
 * parsed yet) answers `Text(text)`, the WHOLE source as one text the main
 * thread lays out in a single pass — and even the parsed path measures every
 * block of the message at once inside one row. The hub caps agent content at
 * 64 Ki units at ingest, so this is about the real documents that cap still
 * allows, not theory.
 *
 * The admission scan stays cheap on purpose: no grapheme walk on the main
 * thread — [String.length] is already a UTF-16 cap (a grapheme takes at
 * least one unit, so the page cut's own character budget can only admit
 * less), and one pass over the separators the page cut counts (CRLF as one
 * break) says whether the line budget holds, breaking at the first breach.
 * Only the real page cut pays the grapheme walk.
 */
internal fun fitsAgentProseInline(text: String, budget: TextBudget = ToolPageBudget): Boolean {
    if (text.length > budget.characters) return false
    var lines = 1
    var index = 0
    while (index < text.length) {
        when (text[index]) {
            '\r' -> {
                if (index + 1 < text.length && text[index + 1] == '\n') index++
                lines++
            }
            '\n', '\u0085', '\u2028', '\u2029' -> lines++
            else -> Unit
        }
        if (lines > budget.lines) return false
        index++
    }
    return true
}

/**
 * The page starts [readTextPage] cuts [source] into, through the page that
 * carries [hit] — the pages a search jump walks to open the fold on the part
 * its word is on. [hit] outside the text (or negative) answers `[0]`; a hit
 * past the last page walks to the last page. Off the caller's thread: the
 * walk is as long as the text up to [hit].
 */
internal fun agentProsePageStartsThrough(
    source: String,
    hit: Int,
    budget: TextBudget = MessagePageBudget,
    checkpoint: () -> Unit = {},
): List<Int> {
    val starts = mutableListOf(0)
    if (hit < 0) return starts
    checkpoint()
    var end = textPageEnd(source, 0, budget)
    while (end < source.length && hit >= end) {
        checkpoint()
        starts += end
        val next = textPageEnd(source, end, budget)
        // A page always advances; the guard only keeps a pathological input
        // from spinning.
        if (next <= end) break
        end = next
    }
    return starts
}

/**
 * The settled document too long for [fitsAgentProseInline], read a part at a
 * time. The part on screen is the text as it was written — plain, selectable,
 * never re-parsed (a part cut at a page boundary is not a document: a fence,
 * a reference definition or a list the cut passes through stays its raw
 * source on both sides, see [AgentProsePageText]) — and the original stays
 * whole under the pager: the labeled part buttons walk it page by page
 * ([MessagePageBudget], the reader's own page), and [FullTextAction] — a
 * labeled button, not just the row's icons — copies or exports it. The copy
 * carries only the folded document's own text ([source] is the display text
 * the summary footer was already split off of); the message row's own
 * actions underneath are untouched. Nothing is cut, nothing fakes a height:
 * a part lays out at its natural height, and the part on screen is one
 * selectable surface (`agent-text-selectable`), as the unsplit message's is.
 *
 * This is [app.hapi.companion.feature.chat.PagedTextContent] — the same
 * reader the tool pages use — carrying prose instead of code, and owning its
 * page state so a search jump can open the fold on the part its word starts
 * on: the located card's outline already says where a hit that cannot paint
 * is, and this is the continuation — the highlight (and the anchor the
 * transcript scrolls to, `LocalSearchWordAnchor`) lands on the part the
 * reader is looking at.
 *
 * A row still carrying a wire-truncated copy asks for its full message the
 * way an expanded reasoning card does (`ensureFullMessage`, R3-12): the
 * parts re-page over the original as it arrives in place.
 */
@Composable
private fun AgentProsePages(source: String, blockId: String, modifier: Modifier = Modifier) {
    var starts by rememberSaveable(blockId) { mutableStateOf(listOf(0)) }
    val start = starts.last().coerceIn(0, source.length)
    val page = remember(source, start) { readTextPage(source, start) }
    // Reading the document asks for the rest of a truncated copy, as a card
    // expanding does; a full row in place re-pages over the original.
    val interactions = LocalChatInteractions.current
    LaunchedEffect(blockId) {
        interactions?.ensureFullMessage?.invoke(blockId)
    }
    // A locate jump's word, when the part on screen does not carry it: open
    // the fold on the part the word starts on, so the highlight paints and
    // the anchor reports instead of the hit hiding behind parts the reader
    // would have to walk blind. The whole seed — finding the first hit and
    // walking the pages to it — runs off the main thread: a word with many
    // occurrences would allocate a range per hit, and only the first is
    // needed (`indexOf`, the same case-insensitive first-match rule the
    // range scan applies to a trimmed needle). A word the visible text does
    // not contain (it sits in a code run, or in the hidden summary trailer)
    // paints nothing, as it always has — the located card's own outline
    // stands for it.
    val target = LocalSearchMatch.current
    LaunchedEffect(target, source) {
        val query = target?.takeIf { it.active }?.query ?: return@LaunchedEffect
        val requestedStarts = starts
        val seeded = withContext(Dispatchers.Default) {
            val hit = firstSearchMatchOffset(source, query)
            when {
                hit < 0 -> null
                hit >= start && hit < page.end -> null // the part on screen carries it
                else -> agentProsePageStartsThrough(source, hit) { coroutineContext.ensureActive() }
            }
        } ?: return@LaunchedEffect
        // A page button pressed during worker search is newer reading intent.
        if (starts === requestedStarts && seeded.last() != starts.last()) starts = seeded
    }
    Column(
        modifier = modifier.fillMaxWidth().testTag("agent-text-paged"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        FullTextAction(source)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            TextButton(
                onClick = { starts = starts.dropLast(1) },
                enabled = starts.size > 1,
                modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("agent-prose-previous"),
            ) { Text(stringResource(R.string.chat_previous_part)) }
            TextButton(
                onClick = {},
                enabled = false,
                modifier = Modifier.weight(1f).testTag("agent-prose-part"),
            ) { Text(stringResource(R.string.chat_part_number, starts.size)) }
            TextButton(
                onClick = { starts = starts + page.end },
                enabled = page.end < source.length,
                modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("agent-prose-next"),
            ) { Text(stringResource(R.string.chat_next_part)) }
        }
        SelectionContainer(modifier = Modifier.testTag("agent-text-selectable")) {
            AgentProsePageText(page.text)
        }
    }
}

/**
 * One part of the folded document: the text as it was written, plain and
 * selectable — the reader's own paged body renders its pages this way — and
 * never re-parsed as Markdown, because a part cut at a page boundary is not
 * a document: a fence, a link reference definition or a list the cut passes
 * through must stay its raw source on both sides of it rather than render as
 * something it is not (and drop the characters that made it one). The page
 * cut itself is grapheme-safe ([readTextPage]), so an emoji family a part
 * boundary lands near is never torn in half.
 *
 * A search jump's word paints on the part that carries it
 * ([highlightSearchMatches]) and reports where it landed for the transcript's
 * scroll (`LocalSearchWordAnchor`), exactly as the user prompt's plain text
 * does. A word that straddles a part boundary is not a whole occurrence on
 * either side of it, so it paints on neither: the fold opens on the part the
 * word starts on, and the located card's outline stands for what cannot
 * paint — as it does for a word inside a code run.
 */
@Composable
private fun AgentProsePageText(text: String) {
    val target = LocalSearchMatch.current?.takeIf { it.active }
    val anchor = LocalSearchWordAnchor.current
    val tokens = MaterialTheme.hapiTokens
    val style = LocalHapiTypeStyles.current.body
    val highlighted = remember(text, target?.query, tokens.searchMatchBg, tokens.searchMatchFg) {
        target?.let {
            highlightSearchMatches(AnnotatedString(text), it.query, emptyList(), tokens.searchMatchBg, tokens.searchMatchFg)
        }
    }
    val shown = highlighted?.text ?: AnnotatedString(text)
    if (highlighted == null || anchor == null) {
        Text(shown, style = style, modifier = Modifier.fillMaxWidth().testTag("agent-text-page"))
        return
    }
    // Measure and placement can arrive in either order; report the word only
    // once this text has both (the prompt's plain text does the same).
    var measured by remember(shown) { mutableStateOf<TextLayoutResult?>(null) }
    var topInRoot by remember { mutableStateOf<Float?>(null) }
    LaunchedEffect(measured, topInRoot, highlighted.first, anchor) {
        val top = topInRoot ?: return@LaunchedEffect
        val layout = measured ?: return@LaunchedEffect
        anchor(top + layout.getBoundingBox(highlighted.first.first).top)
    }
    Text(
        shown,
        style = style,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("agent-text-page")
            .onGloballyPositioned { topInRoot = it.positionInRoot().y },
        onTextLayout = { measured = it },
    )
}

// ── the seam the split takes out ────────────────────────────────────────────

/**
 * The vertical gap between two blocks of ONE message, as `Markdown` would lay
 * them out if they had never been split (P7b).
 *
 * Splitting at blank lines gives each side its own `Markdown`, and that call
 * hands its first block no top margin and its last paragraph no bottom margin
 * (`last:mb-0` of the web's `.aui-md`): laid out side by side, the two blocks
 * would touch. So the gap the reader used to see is measured here and put back
 * by a spacer between them.
 *
 * The numbers mirror `Markdown.blockMargins` / `MarkdownBlockChildren`'s gap
 * rule — the one place the app turns the web's element margins into dp. They are
 * duplicated rather than shared because the markdown renderer keeps them private
 * to its own walker; [streamingSeamGap] and its golden test are what pin them.
 */
// The paragraph sentinel describes the visible plain fallback, never inserted into an AST.
private val UnparsedProseEdge = Paragraph()

/** Source-based oracle for the golden spacing tests; production uses already prepared trees. */
internal fun streamingSeamGap(previous: String, next: String): Dp = streamingBlockGap(
    MarkdownTransforms.parse(previous).lastChild,
    MarkdownTransforms.parse(next).firstChild,
)

private fun streamingBlockGap(above: Node?, below: Node?): Dp {
    if (above == null || below == null) return 0.dp
    val unsplit = when {
        // A title owns the block under it (MarkdownBlockChildren).
        above is Heading -> blockMargin(above, first = false, last = false).second
        // Text, then a block that starts a shape of its own.
        above is Paragraph &&
            (below is BulletList || below is OrderedList || below is BlockQuote || below is TableBlock) ->
            MarkdownMetrics.TextToBlockGap
        else -> maxOf(
            blockMargin(above, first = false, last = false).second,
            blockMargin(below, first = false, last = false).first,
        )
    }
    // What the two separate `Markdown` calls contribute on their own.
    val split = blockMargin(above, first = false, last = true).second + blockMargin(below, first = true, last = false).first
    return (unsplit - split).coerceAtLeast(0.dp)
}

/**
 * A block's own CSS margins, top and bottom — `Markdown.blockMargins`' table.
 * A paragraph loses them as the first or last child (the web's `last:mb-0`);
 * nothing else does.
 */
private fun blockMargin(node: Node, first: Boolean, last: Boolean): Pair<Dp, Dp> = when (node) {
    is Paragraph -> (if (first) 0.dp else MarkdownMetrics.TextGap) to
        (if (last) 0.dp else MarkdownMetrics.TextGap)
    is Heading -> headingMetrics(node.level).let { metrics ->
        (if (first) 0.dp else metrics.top) to (if (last) 0.dp else metrics.bottom)
    }
    is BulletList, is OrderedList -> MarkdownMetrics.TextGap to MarkdownMetrics.TextGap
    is BlockQuote, is TableBlock -> MarkdownMetrics.BlockGap to MarkdownMetrics.BlockGap
    is ThematicBreak -> MarkdownMetrics.RuleGap to MarkdownMetrics.RuleGap
    is MathBlockNode -> MarkdownMetrics.MathGap to MarkdownMetrics.MathGap
    // Code blocks and raw HTML carry their own box, with no margin of their own.
    else -> 0.dp to 0.dp
}

@Composable
internal fun NotifySummaryFooter(summary: NotifySummary, modifier: Modifier = Modifier) {
    val tokens = MaterialTheme.hapiTokens
    val summaryText = summary.summary?.trim().orEmpty()
    val actionText = summary.action?.trim().orEmpty()
    val rawStatus = summary.status?.trim()?.lowercase().orEmpty()
    if (summaryText.isEmpty() && actionText.isEmpty() && rawStatus.isEmpty()) return

    val statusLabel = when (rawStatus) {
        "done" -> stringResource(R.string.session_summary_status_done)
        "blocked" -> stringResource(R.string.session_summary_status_blocked)
        "needs_review" -> stringResource(R.string.session_summary_status_needs_review)
        "needs_decision" -> stringResource(R.string.session_summary_status_needs_decision)
        "failed" -> stringResource(R.string.session_summary_status_failed)
        "stalled" -> stringResource(R.string.session_summary_status_stalled)
        "" -> stringResource(R.string.session_summary_label)
        else -> rawStatus.replace('_', ' ').replaceFirstChar { it.uppercase() }
    }
    val dotColor = when (rawStatus) {
        "failed" -> tokens.badgeErrorText
        "blocked", "needs_review", "needs_decision", "stalled" -> tokens.badgeWarningText
        else -> MaterialTheme.hapi.hint
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 8.dp)
            .testTag("notify-summary-footer"),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        HorizontalDivider(color = tokens.divider)
        Row(
            modifier = Modifier.padding(top = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (rawStatus == "done") {
                Icon(
                    imageVector = HapiIcons.Check,
                    contentDescription = statusLabel,
                    tint = tokens.badgeSuccessText,
                    modifier = Modifier.size(16.dp),
                )
            } else {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(Modifier.size(6.dp).clip(CircleShape).background(dotColor))
                    Text(
                        text = statusLabel,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                }
            }
            if (summaryText.isNotEmpty()) {
                Text(
                    text = summaryText,
                    style = MaterialTheme.typography.bodyMedium,
                    color = tokens.fg,
                )
            }
        }
        if (actionText.isNotEmpty() && actionText != summaryText) {
            Text(
                text = "→ $actionText",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
            )
        }
    }
}

/**
 * Extended thinking, drawn as the web's `ReasoningGroup` (`reasoning.tsx`):
 * a rounded card on the reasoning background, 12px above and below
 * (`my-3`), whose one line — a 12px chevron, then "Reasoning" at 12px medium
 * in the hint color, 14px in from the sides and 10px from the top and
 * bottom — opens the reasoning under a hairline: a 1px rule, then the text
 * at 12px from the rule and 14 from the sides, in the foreground color like
 * any other Markdown, in a box at most 60% of the window high that scrolls
 * inside. The initial fold follows the Chat settings `reasoningCollapsed`
 * preference.
 *
 * A part the agent is still writing is the web's live card: it opens itself
 * while it streams, wears the pulsing dot beside its title, and keeps its
 * own tail in view as the text grows. A reader who folds it by hand keeps it
 * folded — streaming never forces it open again — and once the turn ends the
 * card goes quiet: no dot, no auto-open, no inner follow.
 */
@Composable
fun AgentReasoningBlockView(block: AgentReasoningBlock, modifier: Modifier = Modifier) {
    // Read outside the initializer: the rememberSaveable lambda is not
    // composable, and only the *initial* fold follows the preference anyway
    // (stack Chat settings `reasoningCollapsed`; Android ships collapsed).
    val chatSettings = LocalChatSettings.current
    val interactions = LocalChatInteractions.current
    val streaming = block.id in LocalStreamingBlocks.current
    var expanded by rememberSaveable(block.id) { mutableStateOf(chatSettings.reasoningCollapsed.not()) }
    // The reader's own fold, remembered for this block: while it is set the
    // live card stays shut (`reasoningCollapsed` in the web's effect).
    var foldedByReader by rememberSaveable(block.id) { mutableStateOf(false) }
    // Whether the card follows its tail: on when it opens itself, off once
    // the reader drags it away from the bottom.
    var followsTail by remember(block.id) { mutableStateOf(true) }
    LaunchedEffect(streaming, foldedByReader) {
        // web: `if (!isStreaming) return; const nextOpen = !reasoningCollapsed; setIsOpen(nextOpen)`.
        if (!streaming || foldedByReader) return@LaunchedEffect
        expanded = true
        followsTail = true
    }
    LaunchedEffect(block.id, expanded) {
        if (expanded) interactions?.ensureFullMessage?.invoke(block.id)
    }
    val hint = MaterialTheme.hapi.hint
    val chevronRotation by animateFloatAsState(if (expanded) 90f else 0f, label = "reasoning-chevron")
    val divider = MaterialTheme.hapi.divider
    val stateLabel = stringResource(if (expanded) R.string.chat_reasoning_state_expanded else R.string.chat_reasoning_state_collapsed)
    // web: `max-h-[60vh]` — three fifths of the window.
    val bodyMaxHeight = with(LocalDensity.current) {
        LocalWindowInfo.current.containerSize.height.toDp() * 0.6f
    }
    val bodyScroll = rememberScrollState()
    // A finger on the card is the reader taking the inside over: the follow
    // stops until they put it back at the bottom.
    LaunchedEffect(bodyScroll, streaming, expanded) {
        bodyScroll.interactionSource.interactions.collect { interaction ->
            if (interaction is DragInteraction.Start) followsTail = false
        }
    }
    // web `useLayoutEffect`: a live card holds its tail while the text grows.
    LaunchedEffect(streaming, expanded, block.text, followsTail) {
        if (!streaming || !expanded || !followsTail) return@LaunchedEffect
        bodyScroll.scrollTo(bodyScroll.maxValue)
    }

    // web: `aui-reasoning-group my-3 rounded-2xl bg-[var(--app-reasoning-bg)]`.
    Column(
        modifier
            .testTag("reasoning-card")
            .fillMaxWidth()
            .padding(vertical = 12.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(MaterialTheme.hapi.reasoningBackground),
    ) {
        // web: `flex items-center gap-1.5 px-3.5 py-2.5 text-xs font-medium text-[var(--app-hint)]`.
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button) {
                    val next = !expanded
                    expanded = next
                    foldedByReader = !next
                    if (next) followsTail = true
                }
                .semantics { stateDescription = stateLabel }
                .padding(horizontal = 14.dp, vertical = 10.dp)
                .testTag("reasoning-toggle"),
        ) {
            // web: a 12px chevron that turns a quarter once the block is open.
            Icon(
                imageVector = HapiIcons.ReasoningChevron,
                contentDescription = null,
                tint = hint,
                modifier = Modifier.size(12.dp).rotate(chevronRotation),
            )
            Text(
                text = stringResource(R.string.chat_reasoning),
                style = MaterialTheme.typography.bodySmall.copy(fontWeight = FontWeight.Medium),
                color = hint,
            )
            // web: `{isStreaming && <span className="ml-1 …"><ShimmerDot /></span>}`.
            if (streaming) {
                StreamingPulseDot(modifier = Modifier.padding(start = 4.dp), tint = hint)
            }
        }
        if (expanded) {
            // web `aui-reasoning-scroll`: `border-t px-3.5 py-3` — the rule
            // takes a pixel of the box — and the text is ordinary Markdown, in
            // the foreground color.
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = bodyMaxHeight)
                    .verticalScroll(bodyScroll),
            ) {
                Column(
                    modifier = Modifier
                        .testTag("reasoning-body")
                        .fillMaxWidth()
                        .drawBehind {
                            drawLine(
                                color = divider,
                                start = Offset(0f, 0f),
                                end = Offset(size.width, 0f),
                                strokeWidth = 1.dp.toPx(),
                            )
                        }
                        .padding(start = 14.dp, end = 14.dp, top = 13.dp, bottom = 12.dp),
                ) {
                    // The same live-tail rules as prose (P7a): a fence this card
                    // is still writing waits at its source for its closer.
                    val unclosedFence = remember(block.text, streaming) {
                        streaming && MarkdownTransforms.hasUnclosedTrailingFence(block.text)
                    }
                    CompositionLocalProvider(
                        LocalMarkdownStreaming provides MarkdownStreaming(
                            isStreaming = streaming,
                            hasUnclosedFence = unclosedFence,
                        ),
                    ) {
                        Markdown(text = block.text, modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
    }
}

@Preview(showBackground = true)
@Composable
private fun AgentTextBlockPreview() {
    HapiTheme {
        Surface {
            Column(modifier = Modifier.padding(12.dp)) {
                AgentTextBlockView(
                    AgentTextBlock(
                        id = "a1",
                        localId = null,
                        createdAt = 0,
                        invokedAt = null,
                        text = "The failing test was a **cursor regression**:\n\n" +
                            "1. `beforeSeq` lost its `beforeAt` half\n" +
                            "2. the hub returned `reset: true`\n\n" +
                            "```kotlin\nval cursor = MessagePosition(at, seq)\n```",
                        meta = null,
                    ),
                )
                AgentReasoningBlockView(
                    AgentReasoningBlock(
                        id = "r1",
                        localId = null,
                        createdAt = 0,
                        invokedAt = null,
                        text = "The user wants pagination fixed. Let me check the cursor pair first…",
                        meta = null,
                    ),
                )
            }
        }
    }
}
