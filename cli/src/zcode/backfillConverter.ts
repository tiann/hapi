/**
 * Native message record → hub wire messages (resume backfill + pull-loop
 * mirror). Probe-verified shapes (2026-12-11, /tmp/p6probe/backsync*.mjs,
 * toolpart.mjs, probe7.mjs):
 *
 *  - record = `{info, parts}`; parts types: step-start | reasoning | text |
 *    tool | step-finish | timeline | compaction
 *  - tool part = `{callId, tool (name), state:{input, output?, status, title}}`
 *  - compaction part = `{auto, metadata:{compactReason, boundaryId, …}}`
 *  - runtime injections (todo/system reminders) carry `synthetic` /
 *    `visibility:'model-only'` / `semantics.uiVisibility:'hidden'`
 *  - user prompts carry `metadata.inputIntent.inputOrigin` ('desktop' for
 *    desktop-typed prompts) — the pull mirror emits user messages only for
 *    desktop origin (phone/CLI sends already have hub rows)
 *
 * Wire output mirrors `convertAgentMessage`'s CodexMessage shapes so the web
 * ToolCard/reducer renders backfilled history exactly like live turns.
 */
import type { ZCodeMessageRecord } from './types'

export type BackfillWireMessage =
    | { type: 'message'; message: string }
    | { type: 'reasoning'; message: string; id: string }
    | { type: 'tool-call'; name: string; callId: string; input: unknown; status?: string; nativeTitle?: string }
    | { type: 'tool-call-result'; callId: string; output: unknown; is_error: boolean }
    | { type: 'system'; subtype: 'compact_boundary'; compactMetadata: { trigger: string; preTokens: number } }

export interface BackfillMessage {
    messageId: string
    role: 'user' | 'assistant'
    /** Wire messages in part order. User records carry a single text message. */
    messages: BackfillWireMessage[]
    /** `metadata.inputIntent.inputOrigin` — user records only (pull filter). */
    inputOrigin?: string
    /** `info.parentMessageId` — assistant records (own-turn dedupe). */
    parentMessageId?: string
    /** `info.time.created` — native epoch ms; rides the hub socket `createdAt`
     *  so replayed rows keep transcript chronology instead of arrival order. */
    createdAt?: number
}

/** User-visible record filter (synthetic/model-only/hidden are injections). */
export function isUserVisibleRecord(record: ZCodeMessageRecord): boolean {
    const info = record.info
    if (!info) return false
    if (info.synthetic === true) return false
    if (info.visibility === 'model-only') return false
    if (info.semantics?.uiVisibility === 'hidden') return false
    return info.role === 'user' || info.role === 'assistant'
}

function textOf(parts: ZCodeMessageRecord['parts'], type: string): string {
    return (parts ?? [])
        .filter((part) => part.type === type && typeof part.text === 'string' && part.text.trim().length > 0)
        .map((part) => part.text as string)
        .join('\n\n')
        .trim()
}

/**
 * Convert one native record to wire messages. Returns null for invisible
 * records and for messages without any renderable content (tool-only rounds
 * still render — they carry tool-call parts; step-only rounds do not).
 */
export function convertRecordToWire(record: ZCodeMessageRecord): BackfillMessage | null {
    const info = record.info
    if (!info || !isUserVisibleRecord(record)) return null
    const messageId = typeof info.messageId === 'string' ? info.messageId : ''
    const parts = record.parts ?? []

    const createdAt = typeof info.time?.created === 'number' ? info.time.created : undefined

    if (info.role === 'user') {
        const text = textOf(parts, 'text')
        if (!text) return null
        const inputIntent = (info.metadata as { inputIntent?: { inputOrigin?: unknown } } | undefined)?.inputIntent
        return {
            messageId,
            role: 'user',
            messages: [{ type: 'message', message: text }],
            ...(typeof inputIntent?.inputOrigin === 'string' ? { inputOrigin: inputIntent.inputOrigin } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
        }
    }

    const out: BackfillWireMessage[] = []
    for (const part of parts) {
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
            out.push({ type: 'message', message: part.text })
        } else if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim()) {
            out.push({
                type: 'reasoning',
                message: part.text,
                id: typeof part.partId === 'string' ? part.partId : messageId,
            })
        } else if (part.type === 'tool') {
            const callId = typeof part.callId === 'string' ? part.callId : ''
            if (!callId) continue
            const name = typeof part.tool === 'string' && part.tool ? part.tool : 'tool'
            const state = (part.state ?? {}) as { input?: unknown; output?: unknown; status?: string; title?: string }
            out.push({
                type: 'tool-call',
                name,
                callId,
                input: state.input ?? null,
                ...(typeof state.status === 'string' ? { status: state.status } : {}),
                ...(typeof state.title === 'string' && state.title ? { nativeTitle: state.title } : {}),
            })
            if (state.output !== undefined && state.output !== null) {
                out.push({
                    type: 'tool-call-result',
                    callId,
                    output: state.output,
                    is_error: state.status === 'failed',
                })
            }
        } else if (part.type === 'compaction') {
            const meta = (part.metadata ?? {}) as { compactReason?: unknown }
            out.push({
                type: 'system',
                subtype: 'compact_boundary',
                compactMetadata: {
                    trigger: typeof meta.compactReason === 'string' ? meta.compactReason : 'auto',
                    preTokens: 0,
                },
            })
        }
        // step-start / step-finish / timeline → skipped (no wire contract)
    }
    if (out.length === 0) return null
    return {
        messageId,
        role: 'assistant',
        messages: out,
        ...(typeof info.parentMessageId === 'string' ? { parentMessageId: info.parentMessageId } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
    }
}

/** Convert a batch of records, dropping nulls (invisible/empty). */
export function convertRecordsToWire(records: ZCodeMessageRecord[]): BackfillMessage[] {
    const out: BackfillMessage[] = []
    for (const record of records) {
        const converted = convertRecordToWire(record)
        if (converted) out.push(converted)
    }
    return out
}