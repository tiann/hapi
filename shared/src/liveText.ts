import { z } from 'zod'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from './modes'
import { unwrapRoleWrappedRecordEnvelope } from './messages'
import { isObject } from './utils'

/**
 * A stream that outgrows these falls back to its completed message. Together
 * they keep a full copy of a session within an SSE connection's write budget.
 */
export const LIVE_TEXT_MAX_CHARS = 256 * 1024
export const LIVE_TEXT_MAX_STREAMS = 8

/**
 * Text an agent is still writing. Never stored: the completed message is the
 * only durable record. `offset` is the UTF-16 position where `text` starts,
 * and offset 0 replaces the whole stream.
 */
export const LiveTextDeltaSchema = z.object({
    streamId: z.string().min(1).max(512),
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
    const data = isObject(record.content.data) ? record.content.data : null
    if (!data) return []
    if (record.content.type === 'output') {
        return Array.isArray(data.liveStreamIds)
            ? data.liveStreamIds.filter((id): id is string => typeof id === 'string')
            : []
    }
    if (record.content.type !== AGENT_MESSAGE_PAYLOAD_TYPE) return []
    return (data.type === 'message' || data.type === 'reasoning') && typeof data.id === 'string' ? [data.id] : []
}
