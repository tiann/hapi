/**
 * Inline image preview stripping for SSE message broadcasts.
 *
 * Pasted screenshots can travel inside user messages as large base64 data URLs
 * (`attachments[].previewUrl`). Keeping thumbnails/icons inline while dropping
 * oversized `data:image/` previews (>24 KiB) from live SSE broadcasts prevents
 * megabyte-scale frames from stalling slow or mobile connections and bloating
 * the replay ring buffer.
 */
export const INLINE_IMAGE_PREVIEW_MAX_BYTES = 24 * 1024

const DATA_IMAGE_PREFIX = 'data:image/'

type JsonObject = Record<string, unknown>
type MessageLike = { content: unknown }

function isStrippedCandidate(item: unknown): item is JsonObject {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const url = (item as JsonObject).previewUrl
    return typeof url === 'string'
        && url.length > INLINE_IMAGE_PREVIEW_MAX_BYTES
        && url.startsWith(DATA_IMAGE_PREFIX)
}

function stripList(list: JsonObject[]): { list: JsonObject[]; changed: boolean } {
    if (!list.some(isStrippedCandidate)) return { list, changed: false }
    return {
        changed: true,
        list: list.map((item) => {
            if (!isStrippedCandidate(item)) return item
            const { previewUrl: _dropped, ...rest } = item
            return { ...rest, hasPreview: true }
        }),
    }
}

/**
 * Return a copy of a message with large inline `data:image/` attachment
 * previews removed (`previewUrl` replaced by `hasPreview: true`). Returns the
 * input message reference unchanged when nothing qualifies and never mutates it.
 */
export function stripLargeInlineImagePreview<T extends MessageLike>(message: T): T {
    const outer = message.content
    if (!outer || typeof outer !== 'object' || Array.isArray(outer)) return message
    const outerRecord = outer as JsonObject
    const inner = outerRecord.content
    const hasInner = inner && typeof inner === 'object' && !Array.isArray(inner)
    const innerList = hasInner ? (inner as JsonObject).attachments : undefined
    const outerList = outerRecord.attachments
    if (!Array.isArray(innerList) && !Array.isArray(outerList)) return message

    let nextOuter = outerRecord
    let nextInner = inner
    if (Array.isArray(innerList)) {
        const result = stripList(innerList as JsonObject[])
        if (result.changed) {
            nextInner = { ...(inner as JsonObject), attachments: result.list }
        }
    }
    if (Array.isArray(outerList) && outerList !== innerList) {
        const result = stripList(outerList as JsonObject[])
        if (result.changed) {
            nextOuter = { ...outerRecord, attachments: result.list }
        }
    }
    if (nextInner === inner && nextOuter === outerRecord) return message
    return {
        ...message,
        content: nextInner === inner ? nextOuter : { ...nextOuter, content: nextInner }
    }
}
