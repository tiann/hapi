/**
 * Remark plugin that stops bare auto-linked URLs at CJK/fullwidth punctuation.
 *
 * GFM can swallow punctuation, following prose and closing emphasis delimiters
 * into a URL. Move the suffix out and repair a matching emphasis wrapper.
 */
import { decodeSourceSpan, getSourceSpan, type SourceSpan } from './markdown-source-spans'

// Use prose punctuation rather than fullwidth character ranges: filenames
// can contain fullwidth hyphens and other non-boundary characters.
const CJK_PUNCT = /[、。，．；：！？　（）［］｛｝＜＞〈〉《》「」『』【】〔〕〖〗〘〙〚〛｟｠｢｣“”‘’…｡､]/u
// Keep bracket-only suffixes that may be part of the URL (#479/#486).
const BRACKETS_ONLY = /^[（）［］｛｝＜＞〈〉《》「」『』【】〔〕〖〗〘〙〚〛｟｠｢｣]+$/
const CLOSING_BRACKETS_BEFORE_PUNCT = /^[）］｝＞〉》」』】〕〗〙〛｠｣]+(?=[、。，．；：！？　…｡､])/u
const TRAILING_ASCII_PUNCT = /[*_.,:;!?'"]+$/
const TRAILING_CUSTOM_PUNCT = /[.,:;!?'"]+$/
const BRACKET_PAIRS: Record<string, string> = { '（': '）', '［': '］', '｛': '｝', '＜': '＞', '〈': '〉', '《': '》', '「': '」', '『': '』', '【': '】', '〔': '〕', '〖': '〗', '〘': '〙', '〚': '〛', '｟': '｠', '｢': '｣' }

interface MdastNode {
    type: string
    url?: string
    value?: string
    children?: MdastNode[]
    position?: { start: { offset?: number }; end: { offset?: number } }
    data?: { sourceSpan?: SourceSpan }
}

function emphasisType(delimiter: string | undefined): 'strong' | 'emphasis' | 'delete' | undefined {
    if (delimiter === '**' || delimiter === '__') return 'strong'
    if (delimiter === '*' || delimiter === '_') return 'emphasis'
    if (delimiter === '~~') return 'delete'
    return undefined
}

/** Where CJK punctuation ends a bare URL and the text around it goes on, or -1. */
export function punctuationBoundary(url: string, isClosingEmphasis: (closing: string, end: number) => boolean = () => false): number {
    function hasQueryContinuation(start: number): boolean {
        const rest = url.slice(start)
        const flag = /^[^#]*&[\p{L}\p{N}._~%-]+\**(?=$|[、。，．；：！？　…｡､])/u.exec(rest)
        const closing = flag?.[0].match(/([*_~])\1*$/)?.[0]
        if (flag && closing && isClosingEmphasis(closing, start + flag[0].length)) return true
        return /^[^#]*&[\p{L}\p{N}._~%-]+(?:=|$|(?=[#、。，．；：！？　…｡､]))/u.test(rest)
    }

    const hostname = /^([a-z][a-z\d+.-]*:\/\/(?:[^/?#@]*@)?)([\p{L}\p{N}\p{M}-]+(?:[.。．｡][\p{L}\p{N}\p{M}-]+)*)/iu.exec(url)
    const hostnameStart = hostname?.[1].length ?? 0
    const hostnameEnd = hostname?.[0].length ?? 0
    for (let i = 0; i < url.length; i++) {
        if (!CJK_PUNCT.test(url[i])) continue
        if (i >= hostnameStart && i < hostnameEnd && /[。．｡]/u.test(url[i])) {
            const labels = url.slice(hostnameStart, i).split(/[.。．｡]/u)
            const ipv4 = labels.length === 4 && labels.every((label) => /^\d{1,3}$/.test(label) && Number(label) <= 255)
            const hostnameSuffix = url.slice(i + 1, hostnameEnd)
            const hasUrlContinuation = /[.。．｡]/u.test(hostnameSuffix) || /^[/:?#]/.test(url.slice(hostnameEnd))
            if (!ipv4 || hasUrlContinuation || !/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(url.slice(i + 1))) continue
        }
        const prefix = url.slice(0, i)
        const inQuery = prefix.includes('?') && !prefix.includes('#')
        if (inQuery && /[?&][^?&#=]+=[^&]*$/u.test(prefix) && hasQueryContinuation(i + 1)) {
            const candidate = prefix.replace(TRAILING_CUSTOM_PUNCT, '')
            const closing = candidate.match(/([*_~])\1*$/)?.[0]
            if (closing && isClosingEmphasis(closing, candidate.length)) return i
            continue
        }
        const closer = BRACKET_PAIRS[url[i]]
        if (closer) {
            const stack = [closer]
            let end = i + 1
            for (; end < url.length; end++) {
                const nestedCloser = BRACKET_PAIRS[url[end]]
                if (nestedCloser) stack.push(nestedCloser)
                else if (url[end] === stack[stack.length - 1]) stack.pop()
                if (stack.length === 0 && !BRACKET_PAIRS[url[end + 1]]) break
            }
            const continuation = url.slice(end + 1)
            const closing = continuation.match(/^([*_~])\1*/)?.[0]
            const afterClosing = closing ? continuation.slice(closing.length).replace(/^[.,:;!?'"]+/, '') : ''
            const closesEmphasis = closing && (afterClosing === '' || CJK_PUNCT.test(afterClosing[0]))
                && isClosingEmphasis(closing, end + 1 + closing.length)
            if (stack.length === 0 && (/^(?:[/?#]|%[\da-fA-F]{2}|(?:[-_－][\p{L}\p{N}._－-]+|@\d+x)?\.[\p{L}\p{N}]|[-_~－][\p{L}\p{N}])/u.test(continuation)
                || (inQuery && /^(?:$|&[\p{L}\p{N}._~-]+=|[、。，．；：！？　…｡､])/u.test(continuation))
                || closesEmphasis)) {
                i = end
                continue
            }
        }
        return i
    }
    return -1
}

function hasLiteralClosing(source: string, span: SourceSpan | undefined, text: string, end: number, closing: string): boolean {
    if (!span) return false
    if (source.slice(span.start, span.end) === text) {
        return source.slice(span.start + end - closing.length, span.start + end) === closing
    }
    const decoded = decodeSourceSpan(source, span)
    if (decoded.value !== text) return false
    const raw = decoded.sourceSpan(end - closing.length, end)
    return source.slice(raw.start, raw.end) === closing
}

function canOpenEmphasis(source: string, start: number | undefined, opening: string): boolean {
    if (start === undefined || source.slice(start - opening.length, start) !== opening) return false
    let slashes = 0
    for (let i = start - opening.length - 1; i >= 0 && source[i] === '\\'; i--) slashes++
    if (slashes % 2 !== 0) return false

    const before = source.slice(0, start - opening.length).match(/.$/u)?.[0] ?? '\n'
    const after = source.slice(start).match(/^./u)?.[0] ?? '\n'
    const beforePunct = /[\p{P}\p{S}]/u.test(before)
    const afterPunct = /[\p{P}\p{S}]/u.test(after)
    const leftFlanking = !/\s/u.test(after) && (!afterPunct || /\s/u.test(before) || beforePunct)
    const rightFlanking = !/\s/u.test(before) && (!beforePunct || /\s/u.test(after) || afterPunct)
    return leftFlanking && (opening[0] !== '_' || !rightFlanking || beforePunct)
}

function visitLinks(node: MdastNode, source?: string): void {
    const children = node.children
    if (!children) return

    for (let i = 0; i < children.length; i++) {
        const child = children[i]
        if (child.type !== 'link') {
            visitLinks(child, source)
            continue
        }

        const url = child.url
        const textChild = child.children?.[0]
        if (typeof url !== 'string' || child.children?.length !== 1
            || textChild?.type !== 'text' || typeof textChild.value !== 'string') continue

        // GFM www. literals have an implicit http:// prefix in the URL.
        const text = textChild.value
        if (text !== url && !(/^www\./i.test(text) && url === `http://${text}`)) continue

        // Explicit [url](url) links and <url> autolinks have a different
        // start offset from their label. Synthetic non-HTTPS links omit positions.
        const linkStart = child.position?.start.offset
        const textStart = textChild.position?.start.offset
        if (linkStart !== undefined && textStart !== undefined && linkStart !== textStart) continue

        // Only pair entire, identical delimiter runs in adjacent siblings.
        const previous = children[i - 1]
        const previousText = previous?.type === 'text' ? previous.value : undefined
        const opening = previousText?.match(/([*_~])\1*$/)?.[0]
        const sourceSpan = getSourceSpan(child)
        const wrapperType = (closing: string | undefined, end: number) => opening === closing && opening
            && (source === undefined || (canOpenEmphasis(source, sourceSpan?.start, opening)
                && hasLiteralClosing(source, sourceSpan, text, end - (url.length - text.length), opening)))
            ? emphasisType(opening) : undefined

        let boundary = punctuationBoundary(url, (closing, end) => wrapperType(closing, end) !== undefined)
        if (boundary === -1) continue

        const custom = !/^https?:\/\//i.test(url)
        const candidate = url.slice(0, boundary).replace(TRAILING_CUSTOM_PUNCT, '')
        const closing = candidate.match(/([*_~])\1*$/)?.[0]
        const wrapper = wrapperType(closing, candidate.length)
        if (!wrapper) {
            boundary += url.slice(boundary).match(CLOSING_BRACKETS_BEFORE_PUNCT)?.[0].length ?? 0
        }
        const trimmed = wrapper && closing
            ? candidate.slice(0, -closing.length)
            : url.slice(0, boundary).replace(custom || closing?.startsWith('_') ? TRAILING_CUSTOM_PUNCT : TRAILING_ASCII_PUNCT, '')
        let tail = url.slice(trimmed.length)

        if (BRACKETS_ONLY.test(url.slice(boundary)) && !wrapper) continue

        child.url = trimmed
        textChild.value = text.slice(0, -tail.length)

        if (wrapper && opening && previousText !== undefined) {
            previous.value = previousText.slice(0, -opening.length)
            children[i] = { type: wrapper, children: [child] }
            tail = tail.slice(opening.length)
            if (!previous.value) {
                children.splice(i - 1, 1)
                i--
            }
        }

        children.splice(i + 1, 0, { type: 'text', value: tail })
        i++ // Skip the newly inserted text node.
    }
}

export default function remarkStripCjkAutolink() {
    return (tree: MdastNode, file?: { value?: unknown }) => {
        visitLinks(tree, file?.value === undefined ? undefined : String(file.value))
    }
}
