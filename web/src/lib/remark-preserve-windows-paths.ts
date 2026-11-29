import type { Literal, Root, RootContent, Text } from 'mdast'
import type { Processor } from 'unified'
import { bareFileLinkRanges, RESTORED_WINDOWS_PATH } from './remark-file-path-links'
import { matchNonHttpsUris } from './remark-non-https-autolink'
import { bareSessionLinkStarts } from './remark-session-path-links'

// Keep matching scoped to space-free drive paths. The separator after the
// drive may have been consumed by Markdown, so verify it against escape tokens.
// Only match the start; scanning the entire suffix for every list item would
// repeatedly rescan long comma- or semicolon-separated messages.
const DRIVE_LIST_DELIMITERS = ',;—，、；。：！？'
const DRIVE_PREFIX = new RegExp(String.raw`(^|[\s<|=:'"\p{Ps}\p{Pi}\uE000-\uF8FF${DRIVE_LIST_DELIMITERS}])[A-Za-z]:`, 'gu')
const PATH_TOKEN_END = /[\s<>"|?*]/u
const MATH_PLACEHOLDER_RANGE = /[\uE000-\uF8FF]/u
const INVALID_PATH_CHARACTER = /[<>:"|?*]/u
const INVALID_SPACED_PATH_CONTINUATION = /[<>"|?*]/u

// Keep a restored path together through Markdown transforms such as line
// breaks, and emit it as plain text after other text has been linkified.
interface RestoredWindowsPath extends Literal {
    type: typeof RESTORED_WINDOWS_PATH
}

declare module 'mdast' {
    interface RootContentMap {
        restoredWindowsPath: RestoredWindowsPath
    }
    interface PhrasingContentMap {
        restoredWindowsPath: RestoredWindowsPath
    }
}

const CLOSING_WRAPPER = new Map([
    ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['«', '»'], ['‹', '›'],
    ['「', '」'], ['『', '』'], ['｢', '｣'], ['(', ')'], ['[', ']'], ['{', '}'],
    ['（', '）'], ['［', '］'], ['｛', '｝'], ['｟', '｠'],
    ['【', '】'], ['〈', '〉'], ['《', '》'], ['〔', '〕'], ['〖', '〗'],
    ['〘', '〙'], ['〚', '〛'],
])

const parseStops = new WeakMap<Processor, ReadonlyMap<string, unknown>>()

/** Keep the actual bracket-math tokens intact during its synchronous reparse. */
export function parseWithWindowsPathStops(
    processor: Processor,
    source: string,
    stops: ReadonlyMap<string, unknown>,
): ReturnType<Processor['parse']> {
    parseStops.set(processor, stops)
    try {
        return processor.parse(source)
    } finally {
        parseStops.delete(processor)
    }
}

type Escape = { offset: number; character: string }
function followsPathSeparator(value: string, index: number, escapeAt: ReadonlyMap<number, string>): boolean {
    const previous = value[index - 1]
    return previous === '\\' || previous === '/' || escapeAt.has(index)
}

function startsWithPathSeparator(value: string, index: number, escapeAt: ReadonlyMap<number, string>): boolean {
    return value[index] === '\\' || value[index] === '/' || escapeAt.has(index)
}


// A closer inside a directory name (draft)backup\.front) must not close the
// surrounding prose. Require a nonempty name tail followed by a path separator.
function continuesDirectoryName(value: string, closer: number, escapeAt: ReadonlyMap<number, string>): boolean {
    const first = closer + 1
    if (startsWithPathSeparator(value, first, escapeAt)) return false
    const isNameTail = (character: string | undefined): boolean => (
        !!character && !PATH_TOKEN_END.test(character) && !/[:\p{Ps}\p{Pe}\p{Pi}\p{Pf}]/u.test(character)
    )
    if (!isNameTail(value[first])) return false
    let index = first + 1
    while (index < value.length && !startsWithPathSeparator(value, index, escapeAt) && isNameTail(value[index])) index++
    return startsWithPathSeparator(value, index, escapeAt)
}

/** Index each kind of wrapper at most once; do not search the remaining line per path. */
function indexWrapperEnds(value: string, opening: string, closing: string, escapeAt: ReadonlyMap<number, string>, stops?: ReadonlyMap<string, unknown>) {
    const ends = new Map<number, number>()
    const pending: number[] = []
    for (let i = 0; i < value.length; i++) {
        const ch = value[i]
        if (ch === '\r' || ch === '\n' || stops?.has(ch)) {
            pending.length = 0
            continue
        }
        if (ch !== opening && ch !== closing) continue
        const afterSeparator = followsPathSeparator(value, i, escapeAt)
        if (ch === closing && !afterSeparator) {
            if (pending.length && closing !== '"' && continuesDirectoryName(value, i, escapeAt)) continue
            if (opening === closing) {
                for (const start of pending) ends.set(start, i)
                pending.length = 0
            } else {
                const start = pending.pop()
                if (start !== undefined) ends.set(start, i)
            }
        }
        if (ch === opening) pending.push(i)
    }
    return ends
}

function pathEnd(
    value: string,
    start: number,
    end: number,
    escapeAt: ReadonlyMap<number, string>,
    links: { starts: ReadonlySet<number>; fileEnds: ReadonlySet<number> },
    stops?: ReadonlyMap<string, unknown>,
): number {
    const assignment = /[A-Za-z_][A-Za-z0-9_.-]*=/y
    let wrapperRunEnd = start
    for (let i = start; i < end; i++) {
        const ch = value[i]
        if (stops?.has(ch) || PATH_TOKEN_END.test(ch)) return i
        // An escaped sentence dot immediately after an original file citation
        // is prose. A dot starting another path component is not.
        if (ch === '.' && escapeAt.get(i) === '.' && links.fileEnds.has(i) &&
            (i + 1 === end || !value[i + 1] || /[\s\p{Pe}\p{Pf}"',;!?]/u.test(value[i + 1]))) return i
        const isDelimiter = DRIVE_LIST_DELIMITERS.includes(ch)
        if (!isDelimiter && !CLOSING_WRAPPER.has(ch)) continue
        const afterSeparator = followsPathSeparator(value, i, escapeAt)
        let candidate = i
        if (isDelimiter) {
            // A neighboring path can appear directly or as `dest=PATH`.
            assignment.lastIndex = i + 1
            candidate = assignment.test(value) ? assignment.lastIndex : i + 1
            if (!afterSeparator && (links.starts.has(i + 1) || links.starts.has(candidate))) return i
        }
        // An opening wrapper can introduce a separate drive path even without
        // a list separator, as in `D:\repo\README.md(E:\repo\.front)`.
        if (CLOSING_WRAPPER.has(value[candidate])) {
            // Every opener in a contiguous run has the same successor.
            // Reuse the endpoint instead of scanning the run once per opener.
            candidate = Math.max(candidate, wrapperRunEnd)
            while (candidate < end && CLOSING_WRAPPER.has(value[candidate])) candidate++
            wrapperRunEnd = candidate
        }
        if (!afterSeparator && links.starts.has(candidate)) return i
        const uncTail = value[candidate + 1]
        if (isDelimiter && candidate < end && value[candidate] === '\\' && uncTail && !/\s/.test(uncTail)) {
            // Preserve the original UNC rendering; Markdown may have collapsed its root.
            if (uncTail === '\\' || escapeAt.get(candidate) === '\\') return i
        }
        if (value[candidate + 1] === ':' && /^[A-Za-z]$/u.test(value[candidate])) {
            const root = candidate + 2
            if (root < end) {
                if (startsWithPathSeparator(value, root, escapeAt)) return i
            }
        }
    }
    return end
}

function hasAnotherDrivePath(value: string, start: number, end: number, escapeAt: ReadonlyMap<number, string>): boolean {
    const candidates = new RegExp(DRIVE_PREFIX)
    candidates.lastIndex = start
    let match: RegExpExecArray | null
    while ((match = candidates.exec(value)) !== null && match.index < end) {
        const root = match.index + match[1].length + 2
        if (root < end && startsWithPathSeparator(value, root, escapeAt)) return true
    }
    return false
}


type Span = { start: number; end: number }

function* protectedUriSpans(value: string, stops?: ReadonlyMap<string, unknown>): IterableIterator<Span> {
    function* scan(start: number, end: number) {
        for (const match of matchNonHttpsUris(value.slice(start, end))) {
            const offset = start + (match.index ?? 0)
            yield { start: offset, end: offset + match[0].length }
        }
    }

    // Math placeholders become separate AST nodes before URI autolinking.
    let start = 0
    if (stops) {
        for (let i = 0; i < value.length; i++) {
            if (!stops.has(value[i])) continue
            if (start < i) yield* scan(start, i)
            start = i + 1
        }
    }
    if (start < value.length) yield* scan(start, value.length)
}

function surroundingLinks(value: string, uris: Iterable<Span>) {
    const starts = new Set<number>()
    const fileEnds = new Set<number>()
    let cursor = 0
    const collect = (end: number) => {
        if (cursor === end) return
        const text = value.slice(cursor, end)
        for (const { start, end: fileEnd } of bareFileLinkRanges(text)) {
            starts.add(cursor + start)
            fileEnds.add(cursor + fileEnd)
        }
        for (const offset of bareSessionLinkStarts(text)) starts.add(cursor + offset)
    }
    // As in the regular pipeline, link matchers should not scan URI queries.
    for (const { start, end } of uris) {
        collect(start)
        cursor = end
    }
    collect(value.length)
    return { starts, fileEnds }
}

function restoreDottedPaths(value: string, escapes: Escape[], stops?: ReadonlyMap<string, unknown>): RootContent[] {
    const parts: RootContent[] = []
    const drivePaths = new RegExp(DRIVE_PREFIX)
    const escapeAt = new Map(escapes.map(({ offset, character }) => [offset, character]))
    const uris = Array.from(protectedUriSpans(value, stops))
    const links = surroundingLinks(value, uris)
    const wrapperEnds = new Map<string, Map<number, number>>()
    let nextUri = 0
    let uri: Span | undefined = uris[nextUri]
    let next = 0
    let lastEnd = 0
    let wrapperEnd = 0
    let match: RegExpExecArray | null
    while ((match = drivePaths.exec(value)) !== null) {
        const boundary = match[1]
        // Only placeholders allocated by this math reparse are boundaries;
        // ordinary user-supplied private-use text has no special meaning.
        if (MATH_PLACEHOLDER_RANGE.test(boundary) && !stops?.has(boundary)) continue
        const start = match.index + boundary.length
        const root = start + 2
        while (next < escapes.length && escapes[next].offset < root) next++
        const rootCharacter = value[root]
        if (rootCharacter !== '\\' && rootCharacter !== '/' && escapes[next]?.offset !== root) {
            // A drive label (C:) is not a path and must not swallow a later one.
            drivePaths.lastIndex = root
            continue
        }
        // Do not split a bare URI (e.g. a path inside a custom URI query).
        while (uri && uri.end <= start) uri = uris[++nextUri]
        if (uri && uri.start <= start) {
            drivePaths.lastIndex = uri.end
            continue
        }
        const inWrapper = start < wrapperEnd
        const closing = CLOSING_WRAPPER.get(boundary)
        let close: number | undefined
        if (closing) {
            let ends = wrapperEnds.get(boundary)
            if (!ends) {
                ends = indexWrapperEnds(value, boundary, closing, escapeAt, stops)
                wrapperEnds.set(boundary, ends)
            }
            close = ends.get(match.index)
        }
        const matchEnd = Math.min(uri?.start ?? value.length, close ?? value.length,
            inWrapper ? wrapperEnd : value.length)
        const end = pathEnd(value, root, matchEnd, escapeAt, links, stops)
        const followedBySpace = /[^\S\r\n]/.test(value[end] ?? '')
        const followedByListSeparator = end < matchEnd && DRIVE_LIST_DELIMITERS.includes(value[end])
        if (!inWrapper && close !== undefined && (followedBySpace || followedByListSeparator)) {
            const canContinueFilename = !INVALID_SPACED_PATH_CONTINUATION.test(value.slice(end, close))
            if (followedBySpace && canContinueFilename && !hasAnotherDrivePath(value, end, close, escapeAt)) {
                // A single unbroken drive root in a spaced wrapper might
                // name one file with spaces; do not restore a prefix.
                drivePaths.lastIndex = close + 1
                continue
            }
            wrapperEnd = close
        }
        // A closing wrapper or math token can end the path before the regex
        // match does. Resume there so adjacent paths are considered too.
        drivePaths.lastIndex = end
        const first = next
        let hasDotEscape = false
        while (next < escapes.length && escapes[next].offset < end) {
            hasDotEscape ||= escapes[next].character === '.'
            next++
        }
        if (!hasDotEscape) continue

        const path: string[] = []
        let cursor = start
        for (let i = first; i < next; i++) {
            const { offset, character } = escapes[i]
            if (character === '\\') continue // Markdown already emitted a separator.
            path.push(value.slice(cursor, offset), '\\')
            cursor = offset
        }
        path.push(value.slice(cursor, end))
        if (start > lastEnd) parts.push({ type: 'text', value: value.slice(lastEnd, start) })
        parts.push({ type: RESTORED_WINDOWS_PATH, value: path.join('') })
        lastEnd = end
    }
    if (parts.length && lastEnd < value.length) parts.push({ type: 'text', value: value.slice(lastEnd) })
    return parts
}

export default function remarkPreserveWindowsPaths(this: Processor) {
    const processor = this
    const pathEscapes = new WeakMap<Text, Escape[]>()
    const extensions = this.data('fromMarkdownExtensions') ?? []
    // Restore the spelling before other transforms can turn parts of the text
    // into links. Only text with an actual dot escape in the same path changes.
    extensions.unshift({
        enter: {
            characterEscapeValue(token) {
                // Markdown already opened the text node but hasn't appended
                // the escaped character. Record the position of its separator.
                const text = this.stack.at(-1)
                if (text?.type !== 'text' || this.stack.at(-2)?.type === 'fragment') return
                const character = this.sliceSerialize(token)
                if (INVALID_PATH_CHARACTER.test(character)) return
                let escapes = pathEscapes.get(text)
                if (!escapes) pathEscapes.set(text, escapes = [])
                escapes.push({ offset: text.value.length, character })
            },
        },
        transforms: [function restoreText(tree: Root) {
            const stops = parseStops.get(processor)
            function visit(node: Root | RootContent): void {
                if (!('children' in node) || node.type === 'link' || node.type === 'linkReference') return
                const children: RootContent[] = node.children
                const updated: RootContent[] = []
                for (const child of children) {
                    if (child.type === 'text') {
                        const escapes = pathEscapes.get(child)
                        if (escapes?.some((escape) => escape.character === '.')) {
                            const parts = restoreDottedPaths(child.value, escapes, stops)
                            if (parts.length) {
                                updated.push(...parts)
                                continue
                            }
                        }
                    } else {
                        visit(child)
                    }
                    updated.push(child)
                }
                // All replacements have the same phrasing position as the text
                // node they replace; no block or table structure is changed.
                if (updated.length !== children.length || updated.some((child, i) => child !== children[i])) {
                    node.children = updated as typeof node.children
                }
            }
            visit(tree)
        }],
    })
    this.data('fromMarkdownExtensions', extensions)
}
