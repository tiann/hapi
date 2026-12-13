package app.hapi.companion.feature.chat.share

import app.hapi.companion.ui.markdown.isMermaidFence
import app.hapi.protocol.markdown.MarkdownTransforms
import app.hapi.protocol.markdown.MathBlockNode
import app.hapi.protocol.markdown.MathInlineNode
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableBody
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
import org.commonmark.node.Text
import org.commonmark.node.ThematicBreak

/**
 * Inline typography of one run of card text — what web `ShareTurnDialog`
 * keeps when it clones the rendered message: bold, italic, strikethrough,
 * inline code and links survive into the picture instead of their markdown
 * source (A).
 */
data class ShareInlineStyle(
    val bold: Boolean = false,
    val italic: Boolean = false,
    val strike: Boolean = false,
    val code: Boolean = false,
    val link: Boolean = false,
) {
    /** True when the run draws as plain body text. */
    val isPlain: Boolean get() = !bold && !italic && !strike && !code && !link

    companion object {
        val Plain = ShareInlineStyle()
    }
}

/**
 * One styled slice of a card line.
 *
 * [mathKey] marks an inline formula (A): [text] is then its LaTeX source — the
 * fallback the run draws as a code chip when no rendered bitmap resolved — and
 * the key names the bitmap the dialog rendered before layout, in the same map
 * the pictures use.
 */
data class ShareInlineRun(
    val text: String,
    val inline: ShareInlineStyle = ShareInlineStyle.Plain,
    val mathKey: String? = null,
)

/** Pixel size of a picture, as the layout needs it to reserve a box (D). */
data class ShareImageSize(
    val width: Int,
    val height: Int,
)

/**
 * One renderable piece of a shared turn.
 *
 * The card is not a markdown blob any more: prose arrives as rich
 * [ShareContentBlock.Prose] runs, fences and CLI output as
 * [ShareContentBlock.Code], `mermaid` fences as [ShareContentBlock.Mermaid]
 * (P6t), GFM tables as [ShareContentBlock.Table], and pictures as
 * [ShareContentBlock.Picture] (A–D).
 */
sealed interface ShareContentBlock {

    /** One paragraph of prose, emphasis carried per run. */
    data class Prose(val runs: List<ShareInlineRun>) : ShareContentBlock

    /** A fence or CLI output: monospace, background, optional language label. */
    data class Code(val language: String?, val text: String) : ShareContentBlock

    /** A GFM table: a header row and body rows of inline runs. */
    data class Table(
        val header: List<List<ShareInlineRun>>,
        val rows: List<List<List<ShareInlineRun>>>,
    ) : ShareContentBlock

    /**
     * A picture. [key] identifies the bytes the dialog resolved before layout;
     * [fallbackLabel] is the file name a missing picture degrades to (D).
     */
    data class Picture(val key: String, val fallbackLabel: String) : ShareContentBlock

    /**
     * A display formula (A). [key] identifies the bitmap the dialog rendered
     * off-screen before layout — the same map the pictures travel in — and
     * [latex] is the source the block falls back to when that bitmap never
     * arrived, so a hostile or unrenderable formula still prints as text.
     */
    data class Math(val key: String, val latex: String) : ShareContentBlock

    /**
     * A `mermaid` fence (B/P6t). [key] identifies the diagram the dialog
     * rendered off-screen through the same pipeline the formulas use, and
     * [source] is the fence's own text — the code block the card falls back to
     * when that renderer gives nothing back, exactly as the thread shows the
     * source while a diagram has not rendered.
     */
    data class Mermaid(val key: String, val source: String) : ShareContentBlock

    /** True when the block would draw nothing. */
    val isEmpty: Boolean
        get() = when (this) {
            is Prose -> runs.all { it.text.isBlank() }
            is Code -> text.isBlank()
            is Table -> header.isEmpty() && rows.isEmpty()
            is Picture -> key.isBlank()
            is Math -> latex.isBlank()
            is Mermaid -> source.isBlank()
        }
}

/**
 * Markdown → card content. The parser is `:core:protocol`'s
 * [MarkdownTransforms.parse], the same one the thread renders with, so the
 * card and the message agree on what the agent wrote; everything here is
 * plain Kotlin and unit-tested without a device.
 */
object ShareCardMarkdown {

    /** Bullet marker per list depth, mirroring the web's `list-disc` row. */
    private const val BULLET = "• "

    /** Parse one body of markdown into card blocks; blank input yields none. */
    fun parse(markdown: String): List<ShareContentBlock> {
        val source = markdown.trim()
        if (source.isEmpty()) return emptyList()
        val out = mutableListOf<ShareContentBlock>()
        appendBlocks(MarkdownTransforms.parse(source), out)
        return out.filterNot { it.isEmpty }
    }

    /** The blocks one shared segment renders as. */
    fun blocksFor(segment: ShareTurnSegment): List<ShareContentBlock> = when (segment.kind) {
        ShareTurnSegmentKind.TEXT -> parse(segment.text)
        // CLI output is not markdown: it is a code block, verbatim (B).
        ShareTurnSegmentKind.CODE -> listOf(ShareContentBlock.Code(language = null, text = segment.text.trimEnd()))
        // A picture without resolved bytes degrades to its file name (D).
        ShareTurnSegmentKind.IMAGE -> listOf(
            ShareContentBlock.Picture(key = segment.media?.key.orEmpty(), fallbackLabel = segment.text),
        )
        ShareTurnSegmentKind.FILE -> listOf(
            ShareContentBlock.Prose(listOf(ShareInlineRun("\uD83D\uDCC4 ${segment.text}"))),
        )
    }

    // ------------------------------------------------------------- blocks --

    private fun appendBlocks(parent: Node, out: MutableList<ShareContentBlock>) =
        appendBlockNodes(parent.firstChild, out)

    private fun appendBlockNodes(start: Node?, out: MutableList<ShareContentBlock>) {
        var node = start
        while (node != null) {
            appendBlockNode(node, out)
            node = node.next
        }
    }

    private fun appendBlockNode(node: Node, out: MutableList<ShareContentBlock>) {
        when (node) {
            is Paragraph -> prose(runsOf(node))?.let(out::add)
            // A heading keeps the card's single type scale; its words are
            // bold so the section still reads as one.
            is Heading -> prose(runsOf(node).map { it.copy(inline = it.inline.copy(bold = true)) })
                ?.let(out::add)

            // A `mermaid` fence is a diagram before it is a code block (B/P6t):
            // the web dispatches on the very same exact language key.
            is FencedCodeBlock -> {
                val language = languageOf(node.info)
                val literal = node.literal.orEmpty().trimEnd('\n')
                out += if (isMermaidFence(language)) {
                    ShareContentBlock.Mermaid(key = ShareCardMermaid.keyFor(literal), source = literal)
                } else {
                    ShareContentBlock.Code(language, literal)
                }
            }
            is IndentedCodeBlock -> out += ShareContentBlock.Code(null, node.literal.orEmpty().trimEnd('\n'))
            is TableBlock -> tableOf(node)?.let(out::add)
            is BulletList -> appendList(node, ordered = false, out)
            is OrderedList -> appendList(node, ordered = true, out)
            is BlockQuote -> appendBlocks(node, out)
            is HtmlBlock -> prose(
                listOf(ShareInlineRun(node.literal.orEmpty().trimEnd('\n'), ShareInlineStyle(code = true))),
            )?.let(out::add)

            is MathBlockNode -> out += ShareContentBlock.Math(
                key = ShareCardMath.keyFor(node.latex, display = true),
                latex = node.latex.trim(),
            )
            // A thematic rule has no line on the card; a bare container
            // (document, list item) is walked through.
            is ThematicBreak -> Unit
            else -> if (node.firstChild != null) appendBlocks(node, out)
        }
    }

    private fun appendList(list: Node, ordered: Boolean, out: MutableList<ShareContentBlock>) {
        val start = (list as? OrderedList)?.markerStartNumber ?: 1
        var index = start
        var item = list.firstChild
        while (item != null) {
            if (item is ListItem) {
                val marker = if (ordered) "$index. " else BULLET
                val first = item.firstChild
                if (first is Paragraph) {
                    prose(listOf(ShareInlineRun(marker)) + runsOf(first))?.let(out::add)
                } else {
                    appendBlocks(item, out)
                }
                // Anything after the first paragraph (a nested list, a code
                // fence) keeps its own block.
                appendBlockNodes(first?.next, out)
                index += 1
            }
            item = item.next
        }
    }

    /** Fence info string: ```` ```kotlin title=… ```` → `kotlin`. */
    private fun languageOf(info: String?): String? =
        info?.trim()?.takeWhile { !it.isWhitespace() }?.takeIf { it.isNotEmpty() && it != "unknown" }

    private fun tableOf(table: TableBlock): ShareContentBlock.Table? {
        val headerRows = mutableListOf<List<List<ShareInlineRun>>>()
        val bodyRows = mutableListOf<List<List<ShareInlineRun>>>()
        var node = table.firstChild
        while (node != null) {
            when (node) {
                is TableHead -> collectRows(node, headerRows)
                is TableBody -> collectRows(node, bodyRows)
                is TableRow -> collectRows(node, bodyRows)
                else -> Unit
            }
            node = node.next
        }
        val header = headerRows.firstOrNull().orEmpty()
        if (header.isEmpty() && bodyRows.isEmpty()) return null
        return ShareContentBlock.Table(header = header, rows = bodyRows)
    }

    private fun collectRows(parent: Node, out: MutableList<List<List<ShareInlineRun>>>) {
        var row = parent.firstChild
        while (row != null) {
            if (row is TableRow) collectRow(row, out)
            row = row.next
        }
    }

    private fun collectRow(row: TableRow, out: MutableList<List<List<ShareInlineRun>>>) {
        val cells = mutableListOf<List<ShareInlineRun>>()
        var cell = row.firstChild
        while (cell != null) {
            if (cell is TableCell) cells += trimRuns(runsOf(cell))
            cell = cell.next
        }
        out += cells
    }

    // ------------------------------------------------------------- inline --

    private fun prose(runs: List<ShareInlineRun>): ShareContentBlock.Prose? {
        val trimmed = trimRuns(runs)
        return if (trimmed.all { it.text.isBlank() }) null else ShareContentBlock.Prose(trimmed)
    }

    private fun trimRuns(runs: List<ShareInlineRun>): List<ShareInlineRun> {
        val copy = runs.toMutableList()
        while (copy.isNotEmpty()) {
            val last = copy.last()
            val text = last.text.trimEnd()
            if (text.isEmpty()) {
                copy.removeAt(copy.lastIndex)
            } else {
                copy[copy.lastIndex] = last.copy(text = text)
                break
            }
        }
        while (copy.isNotEmpty()) {
            val first = copy.first()
            val text = first.text.trimStart()
            if (text.isEmpty()) {
                copy.removeAt(0)
            } else {
                copy[0] = first.copy(text = text)
                break
            }
        }
        return copy
    }

    private fun runsOf(parent: Node): List<ShareInlineRun> {
        val out = mutableListOf<ShareInlineRun>()
        collectInline(parent, ShareInlineStyle.Plain, out)
        return out
    }

    private fun collectInline(parent: Node?, inline: ShareInlineStyle, out: MutableList<ShareInlineRun>) {
        var child = parent?.firstChild
        while (child != null) {
            when (child) {
                is Text -> out.addInline(child.literal, inline)
                is Code -> out.addInline(child.literal, inline.copy(code = true))
                is Emphasis -> collectInline(child, inline.copy(italic = true), out)
                is StrongEmphasis -> collectInline(child, inline.copy(bold = true), out)
                is Strikethrough -> collectInline(child, inline.copy(strike = true), out)
                is Link -> collectInline(child, inline.copy(link = true), out)
                // A picture inside prose keeps its alt text; the card's own
                // pictures are separate blocks.
                is Image -> out.addInline(imageAltText(child), inline)
                is SoftLineBreak, is HardLineBreak -> out.addInline("\n", inline)
                is HtmlInline -> out.addInline(child.literal, inline)
                is MathInlineNode -> out.addInline(
                    child.latex,
                    inline.copy(code = true),
                    ShareCardMath.keyFor(child.latex, display = false),
                )
                else -> collectInline(child, inline, out)
            }
            child = child.next
        }
    }

    private fun imageAltText(image: Image): String = buildString {
        var child = image.firstChild
        while (child != null) {
            if (child is Text) append(child.literal)
            child = child.next
        }
    }

    /** Append [text] to the run list, merging with a neighbouring run of the same style. */
    private fun MutableList<ShareInlineRun>.addInline(
        text: String,
        inline: ShareInlineStyle,
        mathKey: String? = null,
    ) {
        if (text.isEmpty()) return
        val last = lastOrNull()
        // A formula never merges: its key is its identity, and the renderer
        // looks the key up whole, so only plain text runs may be joined.
        if (last != null && last.mathKey == null && mathKey == null && last.inline == inline) {
            this[lastIndex] = last.copy(text = last.text + text)
        } else {
            add(ShareInlineRun(text, inline, mathKey))
        }
    }
}
