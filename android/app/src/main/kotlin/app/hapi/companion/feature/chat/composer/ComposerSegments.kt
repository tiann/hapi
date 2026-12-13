package app.hapi.companion.feature.chat.composer

import app.hapi.protocol.markdown.SessionPathLinks

/** Editing offsets are UTF-16 offsets in the mirror, not in the displayed title or wire text. */
const val COMPOSER_MENTION_MIRROR_CHAR = '\uFFFC'

sealed interface ComposerSegment {
    data class Text(val text: String) : ComposerSegment
    data class Session(val id: String, val title: String) : ComposerSegment
}

data class ComposerSelection(val start: Int, val end: Int = start) {
    val min: Int get() = minOf(start, end)
    val max: Int get() = maxOf(start, end)
    val collapsed: Boolean get() = start == end

    fun clamp(length: Int) = ComposerSelection(start.coerceIn(0, length), end.coerceIn(0, length))
}

/** Segments are the document. Both the native editor mirror and persisted text are projections. */
data class ComposerEdit(val segments: List<ComposerSegment>, val selection: ComposerSelection) {
    val mirror: String get() = ComposerSegments.mirror(segments)
    val text: String get() = ComposerSegments.serialize(segments)
}

/**
 * An external VM edit advances [generation], not a native input/selection echo. The field never
 * rewrites its Editable just to acknowledge an echo (which would interrupt IME composition).
 * Suggestions are undoable; a draft load, send-clear, or other external replacement starts a new
 * history, identified by [historyGeneration]. Neither counter is persisted.
 */
data class ComposerInputValue(
    val edit: ComposerEdit,
    val generation: Long = 0,
    val historyGeneration: Long = 0,
    val composing: Boolean = false,
) {
    val text: String get() = edit.text
    val mirror: String get() = edit.mirror
    val selectionStart: Int get() = edit.selection.start
    val selectionEnd: Int get() = edit.selection.end
}

/** Pure port of web/src/lib/composerSegments.ts. Only session mentions are atoms. */
internal object ComposerSegments {
    // The same escaped-label grammar as the web rich composer. A destination is a session link only
    // if the shared protocol helper accepts it (base paths, strict percent decoding, etc.).
    private val markdownLink = Regex("""\[((?:\\.|[^\]\\])*)\]\(([^)]+)\)""")
    private val escapedLabel = Regex("""\\([\\\[\]])""")

    data class MarkdownLink(val range: IntRange, val sessionId: String?, val label: String)

    /** Also expose non-session link ranges so the user bubble can leave that Markdown literal. */
    fun markdownLinks(source: String): Sequence<MarkdownLink> = markdownLink.findAll(source).map { match ->
        MarkdownLink(
            range = match.range,
            sessionId = SessionPathLinks.parseSessionPathHref(match.groupValues[2]),
            label = escapedLabel.replace(match.groupValues[1]) { it.groupValues[1] },
        )
    }

    /** A replacement glyph in ordinary input is not evidence of a session id. */
    fun plain(text: String): ComposerSegment.Text =
        ComposerSegment.Text(text.replace(COMPOSER_MENTION_MIRROR_CHAR, '\uFFFD'))

    fun session(id: String, title: String): ComposerSegment.Session = ComposerSegment.Session(
        id = id,
        title = Mentions.sanitizeSessionReferenceTitle(title).ifEmpty { id.take(8) },
    )

    fun sessionLink(id: String, title: String): String {
        val target = id.trim()
        if (target.isEmpty()) return ""
        // encodeURIComponent leaves '(' and ')' unescaped. Escape those in a Markdown destination
        // as well, so even ids containing them round-trip without ending the link prematurely.
        val path = Mentions.buildSessionReferencePath(target).replace("(", "%28").replace(")", "%29")
        val label = session(target, title).title.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")
        return "[$label]($path)"
    }

    fun parse(source: String): List<ComposerSegment> = buildList {
        var cursor = 0
        for (link in markdownLinks(source)) {
            val id = link.sessionId ?: continue
            if (link.range.first > cursor) add(plain(source.substring(cursor, link.range.first)))
            add(session(id, link.label))
            cursor = link.range.last + 1
        }
        if (cursor < source.length) add(plain(source.substring(cursor)))
    }.let(::coalesce)

    fun serialize(segments: List<ComposerSegment>): String = buildString {
        for (segment in segments) when (segment) {
            is ComposerSegment.Text -> append(segment.text)
            is ComposerSegment.Session -> append(sessionLink(segment.id, segment.title))
        }
    }

    fun mirror(segments: List<ComposerSegment>): String = buildString {
        for (segment in segments) when (segment) {
            is ComposerSegment.Text -> append(segment.text)
            is ComposerSegment.Session -> append(COMPOSER_MENTION_MIRROR_CHAR)
        }
    }

    fun display(segments: List<ComposerSegment>): String = buildString {
        for (segment in segments) when (segment) {
            is ComposerSegment.Text -> append(segment.text)
            is ComposerSegment.Session -> append('@').append(segment.title)
        }
    }

    fun mirrorLength(segment: ComposerSegment): Int = when (segment) {
        is ComposerSegment.Text -> segment.text.length
        is ComposerSegment.Session -> 1
    }

    fun mirrorLength(segments: List<ComposerSegment>): Int = segments.sumOf(::mirrorLength)

    fun coalesce(segments: List<ComposerSegment>): List<ComposerSegment> {
        val result = mutableListOf<ComposerSegment>()
        for (segment in segments) {
            if (segment is ComposerSegment.Text) {
                if (segment.text.isEmpty()) continue
                val previous = result.lastOrNull() as? ComposerSegment.Text
                if (previous != null) {
                    result[result.lastIndex] = ComposerSegment.Text(previous.text + segment.text)
                    continue
                }
            }
            result += segment
        }
        return result.ifEmpty { listOf(plain("")) }
    }

    fun fromSerialized(text: String, selection: ComposerSelection? = null): ComposerEdit {
        val segments = parse(text)
        val length = mirrorLength(segments)
        return ComposerEdit(segments, selection?.clamp(length) ?: ComposerSelection(length))
    }

    /** Slice by mirror offsets. A session is one UTF-16 unit, so it is either wholly in or out. */
    fun slice(segments: List<ComposerSegment>, start: Int, end: Int): List<ComposerSegment> = buildList {
        var offset = 0
        for (segment in segments) {
            val length = mirrorLength(segment)
            val from = maxOf(start, offset) - offset
            val to = minOf(end, offset + length) - offset
            if (from < to) {
                add(when (segment) {
                    is ComposerSegment.Session -> segment
                    is ComposerSegment.Text -> ComposerSegment.Text(segment.text.substring(from, to))
                })
            }
            offset += length
            if (offset >= end) break
        }
    }

    fun replace(
        segments: List<ComposerSegment>,
        selection: ComposerSelection,
        inserted: List<ComposerSegment>,
    ): ComposerEdit {
        val length = mirrorLength(segments)
        val range = selection.clamp(length)
        val next = coalesce(slice(segments, 0, range.min) + inserted + slice(segments, range.max, length))
        return ComposerEdit(next, ComposerSelection(range.min + mirrorLength(inserted)))
    }

    /** Apply a native edit's actual start/before/count, never infer it from two mirror strings. */
    fun replaceText(segments: List<ComposerSegment>, start: Int, end: Int, text: String): ComposerEdit =
        replace(segments, ComposerSelection(start, end), listOf(plain(text)))

    /** Paste is selection-based even when an autocomplete word happens to surround the cursor. */
    fun paste(edit: ComposerEdit, text: String): ComposerEdit = replace(edit.segments, edit.selection, parse(text))

    fun serializeSelection(edit: ComposerEdit): String? {
        val range = edit.selection.clamp(mirrorLength(edit.segments))
        if (range.collapsed) return null
        return serialize(slice(edit.segments, range.min, range.max))
    }

    /** Replace the whole active word (including the untyped tail), or the ordered selection. */
    fun applySuggestion(edit: ComposerEdit, suggested: ComposerSegment): ComposerEdit {
        val mirror = edit.mirror
        val selection = edit.selection.clamp(mirror.length)
        val active = Mentions.findActiveWord(mirror, selection.start, selection.end)
        val range = active?.let { ComposerSelection(it.offset, it.endOffset) } ?: selection
        val addSpace = range.max == mirror.length || mirror[range.max] != ' '
        val inserted = if (addSpace) listOf(suggested, plain(" ")) else listOf(suggested)
        return replace(edit.segments, range, inserted)
    }

    fun atomAt(segments: List<ComposerSegment>, offset: Int): ComposerSegment.Session? {
        var start = 0
        for (segment in segments) {
            if (segment is ComposerSegment.Session && start == offset) return segment
            start += mirrorLength(segment)
            if (start > offset) return null
        }
        return null
    }

    fun hasAtomIn(segments: List<ComposerSegment>, selection: ComposerSelection): Boolean =
        slice(segments, selection.min, selection.max).any { it is ComposerSegment.Session }

    /** Append without reparsing existing plain text which merely looks like a session link. */
    fun appendParagraph(edit: ComposerEdit, addition: String, separator: String): ComposerEdit {
        val mirror = edit.mirror
        val start = if (mirror.isBlank()) 0 else mirror.trimEnd().length
        val inserted = buildList {
            if (start != 0) add(plain(separator))
            addAll(parse(addition))
        }
        return replace(edit.segments, ComposerSelection(start, mirror.length), inserted)
    }

    /** Accessibility/Compose semantics show titles, but the native editor still uses mirror offsets. */
    fun displayOffset(segments: List<ComposerSegment>, rawOffset: Int): Int {
        var raw = 0
        var shown = 0
        for (segment in segments) {
            val length = mirrorLength(segment)
            if (rawOffset <= raw + length) {
                return shown + when (segment) {
                    is ComposerSegment.Text -> (rawOffset - raw).coerceIn(0, length)
                    is ComposerSegment.Session -> if (rawOffset <= raw) 0 else segment.title.length + 1
                }
            }
            raw += length
            shown += if (segment is ComposerSegment.Session) segment.title.length + 1 else length
        }
        return shown
    }

    fun mirrorSelection(segments: List<ComposerSegment>, start: Int, end: Int): ComposerSelection {
        if (start == end) return ComposerSelection(mirrorOffset(segments, start))
        val low = mirrorOffset(segments, minOf(start, end), roundUp = false)
        val high = mirrorOffset(segments, maxOf(start, end), roundUp = true)
        return if (start < end) ComposerSelection(low, high) else ComposerSelection(high, low)
    }

    private fun mirrorOffset(segments: List<ComposerSegment>, displayedOffset: Int, roundUp: Boolean? = null): Int {
        var raw = 0
        var shown = 0
        for (segment in segments) {
            val length = mirrorLength(segment)
            val visibleLength = if (segment is ComposerSegment.Session) segment.title.length + 1 else length
            if (displayedOffset <= shown + visibleLength) {
                val inside = (displayedOffset - shown).coerceIn(0, visibleLength)
                return raw + if (segment is ComposerSegment.Session) {
                    when {
                        inside == 0 -> 0
                        inside == visibleLength -> 1
                        roundUp != null -> if (roundUp) 1 else 0
                        else -> if (inside * 2 < visibleLength) 0 else 1
                    }
                } else inside
            }
            raw += length
            shown += visibleLength
        }
        return raw
    }
}

/** Segment snapshots (not reparsed Markdown or raw placeholders) restore ids and the real selection. */
internal class ComposerUndoHistory(private val limit: Int = 200) {
    private val undo = ArrayDeque<ComposerEdit>()
    private val redo = ArrayDeque<ComposerEdit>()

    fun record(before: ComposerEdit) {
        undo.addLast(before)
        if (undo.size > limit) undo.removeFirst()
        redo.clear()
    }

    fun clear() {
        undo.clear()
        redo.clear()
    }

    fun undo(current: ComposerEdit): ComposerEdit? = pop(undo, redo, current)
    fun redo(current: ComposerEdit): ComposerEdit? = pop(redo, undo, current)

    private fun pop(from: ArrayDeque<ComposerEdit>, to: ArrayDeque<ComposerEdit>, current: ComposerEdit): ComposerEdit? {
        while (from.isNotEmpty()) {
            val entry = from.removeLast()
            if (entry.segments == current.segments) continue
            to.addLast(current)
            return entry
        }
        return null
    }
}
