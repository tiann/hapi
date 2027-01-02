import { isObject } from '@hapi/protocol'
import type { LiveTextKind } from '@hapi/protocol/liveText'
import type { LiveTextPublisher } from '@/api/liveText'
import type { SDKAssistantMessage, SDKMessage } from '@/claude/sdk'

type LiveBlock = { streamId: string; kind: LiveTextKind; completed: boolean }

/** Feeds the main agent's partial-message events into the live text channel. */
export class ClaudeLiveText {
    private messageId: string | null = null
    private readonly blocks = new Map<number, LiveBlock>()
    private compacting = false

    constructor(private readonly publisher: LiveTextPublisher) {}

    observe(message: SDKMessage): void {
        if (message.type === 'system') {
            // Claude writes its compaction summary through the same stream.
            if (message.subtype === 'status') this.compacting = message.status === 'compacting'
            // `init`: an aborted compaction never reports its end, but the next process starts over.
            if (message.subtype === 'compact_boundary' || message.subtype === 'init') this.compacting = false
            return
        }
        // A manual /compact may finish with only a result.
        if (message.type === 'result') this.compacting = false
        if (message.type !== 'stream_event' || message.parent_tool_use_id || this.compacting) return
        const event = isObject(message.event) ? message.event : null
        if (!event) return
        if (event.type === 'message_start') {
            // A retried request starts a new message without completing the old one.
            for (const block of this.blocks.values()) if (!block.completed) this.publisher.discard(block.streamId)
            this.blocks.clear()
            this.messageId = isObject(event.message) && typeof event.message.id === 'string' ? event.message.id : null
            return
        }
        if (event.type !== 'content_block_delta' || this.messageId === null || typeof event.index !== 'number') return
        const delta = isObject(event.delta) ? event.delta : null
        const kind = delta?.type === 'text_delta' ? 'text' : delta?.type === 'thinking_delta' ? 'reasoning' : null
        const text = kind === 'text' ? delta?.text : delta?.thinking
        if (!kind || typeof text !== 'string') return
        let block = this.blocks.get(event.index)
        if (!block) {
            block = { streamId: `claude:${this.messageId}:${event.index}`, kind, completed: false }
            this.blocks.set(event.index, block)
        }
        if (!block.completed) this.publisher.append(block.streamId, kind, text)
    }

    /**
     * Streams that a completed assistant message replaces. Claude sends one
     * message per finished block, in order and under the streamed message id.
     */
    match(message: SDKAssistantMessage): string[] {
        if (message.parent_tool_use_id || (message.message as { id?: unknown }).id !== this.messageId) return []
        if (!Array.isArray(message.message.content)) return []
        const streamIds: string[] = []
        for (const content of message.message.content) {
            const kind = content.type === 'text' ? 'text' : content.type === 'thinking' ? 'reasoning' : null
            const block = kind && [...this.blocks.values()].find((candidate) => !candidate.completed && candidate.kind === kind)
            if (!block) continue
            block.completed = true
            streamIds.push(block.streamId)
        }
        return streamIds
    }
}
