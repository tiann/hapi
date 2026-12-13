package app.hapi.companion.feature.chat

import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.companion.ui.markdown.ParsedMarkdown
import app.hapi.companion.ui.markdown.ProseLink
import app.hapi.companion.ui.markdown.proseLinks
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.MarkdownTransforms
import app.hapi.protocol.markdown.SessionPathLinks
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.commonmark.node.Code
import org.commonmark.node.Document
import org.commonmark.node.Emphasis
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Link
import org.commonmark.node.LinkReferenceDefinition
import org.commonmark.node.Node
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text

/** One paragraph, excluding the separator already present in the row's visible text. */
data class TranscriptParagraph(val start: Int, val endExclusive: Int)

/** A clickable range in visible UTF-16 text. Blocked destinations produce no range. */
data class TranscriptLink(val start: Int, val endExclusive: Int, val target: TranscriptLinkTarget)

/**
 * The host supplies the same click plumbing as Markdown, including workspace resolution and
 * confirmation for custom schemes. Renderers never open these targets directly.
 */
sealed interface TranscriptLinkTarget {
    data class File(val path: String, val line: Int?) : TranscriptLinkTarget
    data class Session(val sessionId: String) : TranscriptLinkTarget
    data class Navigate(val route: String) : TranscriptLinkTarget
    data class Url(val url: String, val decision: HrefDecision) : TranscriptLinkTarget

    fun dispatchTo(handler: MarkdownLinkHandler) {
        when (this) {
            is File -> handler.onFilePath(path, line)
            is Session -> handler.onSessionReference(sessionId)
            is Navigate -> handler.onSpaRoute(route)
            is Url -> when (decision) {
                HrefDecision.Allowed, is HrefDecision.ConfirmFirst -> handler.onUrl(url, decision)
                HrefDecision.Blocked, is HrefDecision.Navigate -> Unit
            }
        }
    }
}

internal enum class TranscriptRichFallbackReason {
    /** The existing queue did not return a document (admission, parse budget or recoverable failure). */
    DocumentUnavailable,
    ProjectionBudget,
    UnsupportedBlock,
    UnsupportedInline,
    NoVisibleText,
}

/** Complete projection or explicit fallback; partial spans/text are never published. */
internal sealed interface TranscriptRichPlan {
    val source: String

    data class Rich(
        override val source: String,
        val text: String,
        val inline: List<TranscriptRun>,
        val paragraphs: List<TranscriptParagraph>,
        val links: List<TranscriptLink>,
    ) : TranscriptRichPlan

    data class Fallback(
        override val source: String,
        val reason: TranscriptRichFallbackReason,
    ) : TranscriptRichPlan

    fun toTranscriptRow(
        id: String,
        revision: Long,
        kind: TranscriptRowKind = TranscriptRowKind.Assistant,
    ): TranscriptRow = when (this) {
        is Rich -> TranscriptRow(id, revision, text, kind, inline, paragraphs, links, rawText = source)
        is Fallback -> TranscriptRow(id, revision, source, kind)
    }
}

// A deliberately smaller budget than the full Markdown renderer: this projection is only
// for the shared short-text slice. Keep output/AST walks and the legacy link scans bounded.
private const val MAX_RICH_SOURCE_CHARS = 16_384
private const val MAX_PROJECTION_NODES = 4_096
private const val MAX_INLINE_DEPTH = 64
private const val MAX_LINK_SCAN_CHARS = 1_024

/**
 * A cache miss joins the existing bounded, cancellable parse queue; a hit reuses its tree.
 * Both project off-main. Compute once for both renderers; neither adapter parses. Streaming
 * callers pass `publish = false` and, as with other row work, apply only to the current revision.
 */
internal suspend fun MarkdownRenderCache.transcriptRichPlan(
    source: String,
    preserveSoftBreaks: Boolean = false,
    publish: Boolean = true,
): TranscriptRichPlan {
    if (source.length > MAX_RICH_SOURCE_CHARS) {
        return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.ProjectionBudget)
    }
    val parsed = documentQueued(source, publish)
        ?: return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.DocumentUnavailable)
    return withContext(Dispatchers.Default) { projectTranscriptRichPlan(source, parsed, preserveSoftBreaks) }
}

/**
 * Pure, read-only projection of the prepared document for this exact source. The subset is
 * paragraphs plus CommonMark text/breaks/strong/emphasis/code/links; reference definitions
 * are invisible metadata. These ranges are not a claim of product Markdown layout parity.
 */
internal fun projectTranscriptRichPlan(
    source: String,
    parsed: ParsedMarkdown,
    preserveSoftBreaks: Boolean = false,
): TranscriptRichPlan {
    if (source.length > MAX_RICH_SOURCE_CHARS) {
        return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.ProjectionBudget)
    }
    return TranscriptRichProjector(preserveSoftBreaks).project(source, parsed.document)
}

private class TranscriptRichProjector(private val preserveSoftBreaks: Boolean) {
    private val text = StringBuilder()
    private val inline = mutableListOf<TranscriptRun>()
    private val paragraphs = mutableListOf<TranscriptParagraph>()
    private val links = mutableListOf<TranscriptLink>()
    private var nodesRemaining = MAX_PROJECTION_NODES

    fun project(source: String, document: Node): TranscriptRichPlan {
        if (document !is Document) {
            return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.UnsupportedBlock)
        }
        var node = document.firstChild
        while (node != null) {
            if (nodesRemaining-- <= 0) {
                return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.ProjectionBudget)
            }
            when (node) {
                is LinkReferenceDefinition -> Unit
                is Paragraph -> {
                    if (paragraphs.isNotEmpty()) text.append("\n\n")
                    val start = text.length
                    inlineChildren(node, insideLink = false, depth = 0)?.let { reason ->
                        return TranscriptRichPlan.Fallback(source, reason)
                    }
                    if (text.length == start) {
                        return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.NoVisibleText)
                    }
                    paragraphs += TranscriptParagraph(start, text.length)
                }
                else -> return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.UnsupportedBlock)
            }
            node = node.next
        }
        if (text.isBlank()) return TranscriptRichPlan.Fallback(source, TranscriptRichFallbackReason.NoVisibleText)
        return TranscriptRichPlan.Rich(source, text.toString(), inline.toList(), paragraphs.toList(), links.toList())
    }

    private fun inlineChildren(parent: Node, insideLink: Boolean, depth: Int): TranscriptRichFallbackReason? {
        if (depth > MAX_INLINE_DEPTH) return TranscriptRichFallbackReason.ProjectionBudget
        var node = parent.firstChild
        while (node != null) {
            if (nodesRemaining-- <= 0) return TranscriptRichFallbackReason.ProjectionBudget
            val start = text.length
            when (node) {
                is Text -> {
                    val literal = node.literal.orEmpty()
                    // Neither a file citation nor a bare URI/session citation is possible without these.
                    if (insideLink || ('.' !in literal && '/' !in literal)) {
                        text.append(literal)
                    } else {
                        if (literal.length > MAX_LINK_SCAN_CHARS) return TranscriptRichFallbackReason.ProjectionBudget
                        appendProse(literal)
                    }
                }
                is SoftLineBreak -> text.append(if (preserveSoftBreaks) '\n' else ' ')
                is HardLineBreak -> text.append('\n')
                is Code -> {
                    val literal = node.literal.orEmpty()
                    if (!insideLink && literal.length > MAX_LINK_SCAN_CHARS) {
                        return TranscriptRichFallbackReason.ProjectionBudget
                    }
                    val path = if (insideLink) null else MarkdownTransforms.matchWholeFilePath(literal)
                    text.append(path?.display ?: literal)
                    addRun(start, TranscriptStyle.Code)
                    if (path != null) addLink(start, TranscriptLinkTarget.File(path.path, path.line))
                }
                is Emphasis, is StrongEmphasis -> {
                    inlineChildren(node, insideLink, depth + 1)?.let { return it }
                    addRun(start, if (node is Emphasis) TranscriptStyle.Emphasis else TranscriptStyle.Strong)
                }
                is Link -> {
                    if (insideLink) return TranscriptRichFallbackReason.UnsupportedInline
                    val destination = node.destination.orEmpty()
                    if (destination.length > MAX_LINK_SCAN_CHARS) return TranscriptRichFallbackReason.ProjectionBudget
                    val onlyChild = node.firstChild
                    if (onlyChild is Text && onlyChild.next == null && onlyChild.literal == destination) {
                        val (url, trailing) = MarkdownTransforms.stripCjkAutolinkArtifacts(destination)
                        text.append(url)
                        addLink(start, classifiedTarget(url))
                        text.append(trailing)
                    } else {
                        inlineChildren(node, insideLink = true, depth = depth + 1)?.let { return it }
                        val file = MarkdownTransforms.rewriteExplicitLinkTarget(destination)
                        val session = if (file == null) SessionPathLinks.parseSessionPathHref(destination) else null
                        addLink(start, when {
                            file != null -> TranscriptLinkTarget.File(file, null)
                            session != null -> TranscriptLinkTarget.Session(session)
                            else -> classifiedTarget(destination)
                        })
                    }
                    if (text.length == start) return TranscriptRichFallbackReason.UnsupportedInline
                }
                else -> return TranscriptRichFallbackReason.UnsupportedInline
            }
            if (text.length > MAX_RICH_SOURCE_CHARS) return TranscriptRichFallbackReason.ProjectionBudget
            node = node.next
        }
        return null
    }

    private fun appendProse(literal: String) {
        var cursor = 0
        for (link in proseLinks(literal)) {
            if (link.range.first < cursor) continue
            text.append(literal, cursor, link.range.first)
            val start = text.length
            when (link) {
                is ProseLink.Uri -> {
                    text.append(link.url)
                    addLink(start, classifiedTarget(link.url))
                    text.append(link.trailing)
                }
                is ProseLink.Session -> {
                    text.append(link.display)
                    addLink(start, TranscriptLinkTarget.Session(link.sessionId))
                }
                is ProseLink.File -> {
                    text.append(link.link.display)
                    addLink(start, TranscriptLinkTarget.File(link.link.path, link.link.line))
                }
            }
            cursor = link.range.last + 1
        }
        text.append(literal, cursor, literal.length)
    }

    private fun addRun(start: Int, style: TranscriptStyle) {
        if (start < text.length) inline += TranscriptRun(start, text.length, style)
    }

    private fun addLink(start: Int, target: TranscriptLinkTarget?) {
        if (target != null && start < text.length) links += TranscriptLink(start, text.length, target)
    }
}

private fun classifiedTarget(url: String): TranscriptLinkTarget? = when (val decision = HrefPolicy.classify(url)) {
    HrefDecision.Blocked -> null
    is HrefDecision.Navigate -> TranscriptLinkTarget.Navigate(decision.target)
    HrefDecision.Allowed, is HrefDecision.ConfirmFirst -> TranscriptLinkTarget.Url(url, decision)
}
