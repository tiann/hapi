import { z } from 'zod'
import { getReasoningStreamId, getTextStreamId, unwrapRoleWrappedRecordEnvelope } from './messages'
import { isObject } from './utils'

/** Bound the hub's memory. A stream that outgrows these falls back to its completed message. */
export const LIVE_TEXT_MAX_CHARS = 256 * 1024
export const LIVE_TEXT_MAX_STREAMS = 8

export const LiveTextStreamIdSchema = z.string().min(1).max(512)

/**
 * Text an agent is still writing. Never stored: the completed message is the
 * only durable record. `offset` is the UTF-16 position where `text` starts,
 * and offset 0 replaces the whole stream.
 */
export const LiveTextDeltaSchema = z.object({
    streamId: LiveTextStreamIdSchema,
    kind: z.enum(['text', 'reasoning']),
    offset: z.number().int().nonnegative(),
    text: z.string().max(LIVE_TEXT_MAX_CHARS)
})

export type LiveTextDelta = z.infer<typeof LiveTextDeltaSchema>
export type LiveTextKind = LiveTextDelta['kind']

/** The stream's text after `delta`, or null when text in between is missing. */
export function applyLiveTextDelta(current: string | undefined, delta: Pick<LiveTextDelta, 'offset' | 'text'>): string | null {
    if (delta.offset === 0) return delta.text
    if (current === undefined || delta.offset > current.length) return null
    const known = current.length - delta.offset
    return known >= delta.text.length ? current : current + delta.text.slice(known)
}

/** Live streams that this stored message replaces. */
export function getCompletedLiveStreamIds(value: unknown): string[] {
    const record = unwrapRoleWrappedRecordEnvelope(value)
    if (record?.role !== 'agent' || !isObject(record.content)) return []
    if (record.content.type === 'output') {
        const ids = isObject(record.content.data) ? record.content.data.liveStreamIds : null
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
    }
    const streamId = getTextStreamId(value) ?? getReasoningStreamId(value)
    return streamId === null ? [] : [streamId]
}
