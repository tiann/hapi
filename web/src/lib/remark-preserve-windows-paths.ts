import type { Root, RootContent, Text } from 'mdast'
import remarkBreaks from 'remark-breaks'
import type { Processor } from 'unified'
import { remarkFilePathLinks, type PlainTextRecovery } from './remark-file-path-links'

// Only recognize simple space-free drive paths. Do not guess where a path
// ends inside quotes, wrappers, or compact expressions.
const DRIVE_PATH = /(?:^|[\s=:：。，、；！？])([A-Za-z]:[\p{L}\p{N}_+~./\\-]+)(?=$|[\s。，、；！？]|[,;!?](?=\s|$))/gu
// An apostrophe between word characters is a contraction, not a wrapper.
const AMBIGUOUS_MARKUP = /["`<>\p{Ps}\p{Pe}]|(?<![\p{L}\p{N}])['’]|['’](?![\p{L}\p{N}])|(?!’)\p{Pf}|\p{Pi}/u
const DOT_PREFIX = /[\p{L}\p{N}_+~-]/u

type Escape = { offset: number; character: string }
type CapturedText = { value: string; escapes: Escape[] }
type CaptureStore = WeakMap<object, CapturedText>

declare module 'unified' {
    interface Data {
        windowsPathCaptures?: CaptureStore
    }
}

function visitText(parent: Root | RootContent, visit: (text: Text, siblings: RootContent[], index: number) => number | void): void {
    if (!('children' in parent) || parent.type === 'link' || parent.type === 'linkReference') return
    const children: RootContent[] = parent.children
    for (let i = 0; i < children.length; i++) {
        const child = children[i]
        if (child.type === 'text') i += visit(child, children, i) ?? 0
        else visitText(child, visit)
    }
}

function recover(value: string, escapes: Escape[]): PlainTextRecovery[] {
    if (AMBIGUOUS_MARKUP.test(value)) return []
    const recoveries: PlainTextRecovery[] = []
    let nextEscape = 0
    for (const match of value.matchAll(DRIVE_PATH)) {
        const end = match.index + match[0].length
        const start = end - match[1].length
        const root = start + 2
        while (nextEscape < escapes.length && escapes[nextEscape].offset < root) nextEscape++
        const firstEscape = nextEscape
        const rooted = value[root] === '\\' || value[root] === '/' || escapes[firstEscape]?.offset === root
        const parts: string[] = []
        let copied = start
        let dotRunEnd = root
        let dotted = false
        let ambiguous = false
        while (nextEscape < escapes.length && escapes[nextEscape].offset < end) {
            const { offset, character } = escapes[nextEscape++]
            if (!rooted || ambiguous) continue
            if (character === '.') {
                if (offset >= dotRunEnd) {
                    dotRunEnd = offset + 1
                    while (dotRunEnd < end && value[dotRunEnd] === '.') dotRunEnd++
                }
                // A single trailing dot (or an ellipsis) can be prose; an
                // explicitly separated terminal `..` is a parent directory.
                const parentAtEnd = dotRunEnd === end && dotRunEnd - offset === 2 && value[offset - 1] !== '.'
                if (dotRunEnd === end && !parentAtEnd) continue
                const next = value[dotRunEnd]
                const dotDirectory = dotRunEnd - offset <= 2 && (next === '\\' || next === '/')
                if (!parentAtEnd && !dotDirectory && !DOT_PREFIX.test(next ?? '')) {
                    ambiguous = true
                    continue
                }
                dotted = true
            }
            parts.push(value.slice(copied, offset), '\\')
            copied = offset
        }
        if (!rooted || !dotted || ambiguous) continue
        parts.push(value.slice(copied, end))
        recoveries.push({ start, end, value: parts.join('') })
    }
    return recoveries
}

/** Carry provenance across the user message's existing hard-break transform. */
export function remarkTrackWindowsPathBreaks(this: Processor) {
    const breakLines = remarkBreaks()
    const processor = this
    return (tree: Root) => {
        const captured = processor.data('windowsPathCaptures')
        if (!captured) return
        visitText(tree, (text, siblings, index) => {
            const original = captured.get(text)
            if (original?.value !== text.value || !/[\r\n]/.test(text.value)) return
            const lineTree: Root = { type: 'root', children: [text] }
            breakLines(lineTree)
            let offset = 0
            let next = 0
            for (const part of lineTree.children) {
                if (part.type === 'break') {
                    offset += text.value.startsWith('\r\n', offset) ? 2 : 1
                } else if (part.type === 'text') {
                    const end = offset + part.value.length
                    const escapes: Escape[] = []
                    while (next < original.escapes.length && original.escapes[next].offset < end) {
                        const escape = original.escapes[next++]
                        escapes.push({ ...escape, offset: escape.offset - offset })
                    }
                    if (escapes.length) captured.set(part, { value: part.value, escapes })
                    offset = end
                }
            }
            siblings.splice(index, 1, ...lineTree.children)
            return lineTree.children.length - 1
        })
    }
}

export default function remarkPreserveWindowsPaths(this: Processor): ReturnType<typeof remarkFilePathLinks> {
    const pending = new WeakMap<Text, Escape[]>()
    const captured: CaptureStore = new WeakMap()
    this.data('windowsPathCaptures', captured)
    const extensions = this.data('fromMarkdownExtensions') ?? []
    extensions.push({
        enter: {
            characterEscapeValue(token) {
                const text = this.stack.at(-1)
                if (text?.type !== 'text' || this.stack.at(-2)?.type === 'fragment') return
                const character = this.sliceSerialize(token)
                if (character !== '.' && character !== '_' && character !== '-' && character !== '+' && character !== '~') return
                let escapes = pending.get(text)
                if (!escapes) pending.set(text, escapes = [])
                escapes.push({ offset: text.value.length, character })
            },
        },
        transforms: [function recordText(tree: Root) {
            visitText(tree, (text) => {
                const escapes = pending.get(text)
                if (escapes?.some(({ character }) => character === '.')) {
                    captured.set(text, { value: text.value, escapes })
                }
            })
        }],
    })
    this.data('fromMarkdownExtensions', extensions)

    // Math and non-file links have run. The normal file matcher still sees
    // the original text; its output merges with only unambiguous recoveries.
    return remarkFilePathLinks({
        recoverPlainText(node) {
            const original = captured.get(node)
            return original && original.value === node.value ? recover(original.value, original.escapes) : undefined
        },
    })
}
