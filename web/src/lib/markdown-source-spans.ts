import { decodeString } from 'micromark-util-decode-string'

export interface SourceSpan {
    start: number
    end: number
}

interface SourceNode {
    position?: { start: { offset?: number }; end: { offset?: number } }
    data?: unknown
}

export function getSourceSpan(node: SourceNode): SourceSpan | undefined {
    const span = (node.data as { sourceSpan?: SourceSpan } | undefined)?.sourceSpan
    if (span) return span
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    return start === undefined || end === undefined ? undefined : { start, end }
}

/** Decode Markdown tokens while retaining the raw span of every UTF-16 unit. */
export function decodeSourceSpan(source: string, span: SourceSpan) {
    const spans: SourceSpan[] = []
    const parts: string[] = []
    const tokens = /\\[!-/:-@[-`{-~]|&(?:#(?:\d{1,7}|x[\da-f]{1,6})|[\da-z]{1,31});|\r\n|[\s\S]/gi
    for (const match of source.slice(span.start, span.end).matchAll(tokens)) {
        const raw = match[0]
        const value = raw === '\r\n' || raw === '\r' ? '\n' : raw === '\0' ? '\uFFFD' : decodeString(raw)
        const start = span.start + match.index
        for (let i = 0; i < value.length; i++) spans.push({ start, end: start + raw.length })
        parts.push(value)
    }
    return {
        value: parts.join(''),
        sourceSpan(start: number, end: number): SourceSpan {
            return { start: spans[start].start, end: spans[end - 1].end }
        },
    }
}
