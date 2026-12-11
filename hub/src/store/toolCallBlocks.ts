import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject } from '@hapi/protocol'
import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'

/**
 * The blocks of a stored row's own content where a tool call or its result
 * lives: the Claude message content blocks (`data.message.content`), the
 * typed agent payload (`data.type` `tool-call` / `tool-call-result`), and
 * the call/result a Codex `agent-run-trace` event carries in its `message`
 * (a child thread's blocking question arrives wrapped in one).
 *
 * Only these are read. The rest of a row's content is output, and an output
 * that embeds a record shaped like a tool call (`data.toolUseResult`) is
 * what a tool returned, not a call the transcript made: counting it as the
 * call hides the real one from the page extension and from input verification.
 */
export function toolCallBlocks(content: unknown): unknown[] {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    const payload = record ? record.content : content
    if (Array.isArray(payload)) return payload
    if (!isObject(payload)) return []
    if (payload.type === 'output') {
        const data = isObject(payload.data) ? payload.data : null
        const message = data && isObject(data.message) ? data.message : null
        return message && Array.isArray(message.content) ? message.content : []
    }
    if (payload.type === AGENT_MESSAGE_PAYLOAD_TYPE) {
        const data = isObject(payload.data) ? payload.data : null
        if (!data) return []
        if (data.type === 'agent-run-trace') {
            // The event's own `message` is the child's call or result block;
            // its input and output stay opaque.
            const message = data.message
            if (Array.isArray(message)) return message
            return isObject(message) ? [message] : []
        }
        return [data]
    }
    return []
}
