import { createHash } from 'node:crypto'
import type { DshForkTurnProof } from '@hapi/protocol/apiTypes'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol/modes'
import type { StoredMessage } from '../store/types'

function unsupported(): never {
    throw new Error('Stored HAPI history does not have a verifiable DSH turn shape')
}

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) unsupported()
    return value as Record<string, unknown>
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).every(key => keys.includes(key))
}

function rejectTruncation(value: unknown): void {
    const pending = [value]
    while (pending.length > 0) {
        const item = pending.pop()
        if (typeof item === 'string' && /…\[hapi: truncated \d+ chars\]…/.test(item)) unsupported()
        if (item && typeof item === 'object') {
            for (const child of Object.values(item)) pending.push(child)
        }
    }
}

function text(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) unsupported()
    return value
}

function digest(domain: 'input' | 'output', value: string | string[]): string {
    // Wire encoding also used by CLI dshForkTurnProof. JSON escapes lone UTF-16
    // surrogates instead of silently replacing them at the UTF-8 encoder.
    return createHash('sha256').update(JSON.stringify([`dsh-fork-${domain}-v1`, value])).digest('hex')
}

type Turn = {
    input: string
    /** Adjacent ACP text fragments coalesce; a tool call separates text spans. */
    output: string[][]
    toolCallIds: string[]
    openCalls: Set<string>
}

/**
 * Project one full persisted HAPI snapshot, in `getAllMessages` (seq ASC) order.
 * The anchor is the exact invoked user localId and the cut is BEFORE that user.
 * A historical assistant action uses the next user localId, supplied by the UI.
 * The caller must also prove the complete sequence against durable native events.
 */
export function projectDshForkProof(messages: readonly StoredMessage[], messageLocalId: string): {
    turns: DshForkTurnProof[]
    keptTurnCount: number
    prefix: StoredMessage[]
} {
    const turns: DshForkTurnProof[] = []
    const invoked: StoredMessage[] = []
    const localIds = new Set<string>()
    const streamIds = new Set<string>()
    const callIds = new Set<string>()
    let seq = 0
    let keptTurnCount: number | undefined
    let cut: number | undefined
    let turn: Turn | undefined
    let readyAfterTurn = false
    const finishTurn = () => {
        if (!turn) return
        const output = turn.output.map(span => span.join(''))
        if (turn.openCalls.size > 0 || !output.at(-1)?.trim() || turns.length >= 10_000) unsupported()
        turns.push({ inputDigest: digest('input', turn.input), outputDigest: digest('output', output), toolCallIds: turn.toolCallIds })
        turn = undefined
    }

    for (const row of messages) {
        // A missing, duplicated, or reordered persisted row makes this a
        // partial snapshot. Sequence here is an integrity check, not a DSH anchor.
        if (row.sessionId !== messages[0]?.sessionId || row.seq !== ++seq) unsupported()
        if (row.localId !== null) {
            if (!row.localId || localIds.has(row.localId)) unsupported()
            localIds.add(row.localId)
        }
        if (row.deliveryPending || row.deliveryState !== undefined) unsupported()
        const envelope = record(row.content)
        const body = record(envelope.content)
        if (row.invokedAt === null) {
            // An ordinary uninvoked queued user has no native counterpart.
            if (envelope.role !== 'user' || row.localId === messageLocalId) unsupported()
            continue
        }
        rejectTruncation(row.content)

        if (envelope.role === 'user') {
            const meta = record(envelope.meta)
            if (body.type !== 'text' || !onlyKeys(body, ['type', 'text', 'attachments'])
                || (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length > 0))
                || !onlyKeys(meta, ['sentFrom', 'deliveryMode', 'translationFailed'])
                || typeof meta.sentFrom !== 'string' || !meta.sentFrom || meta.sentFrom === 'hapi-system'
                || (meta.deliveryMode !== undefined && meta.deliveryMode !== 'queue')
                || !row.localId) unsupported()
            finishTurn()
            if (row.localId === messageLocalId) {
                keptTurnCount = turns.length
                cut = invoked.length
            }
            turn = { input: text(body.text), output: [[]], toolCallIds: [], openCalls: new Set() }
            readyAfterTurn = false
        } else if (envelope.role === 'agent') {
            if (body.type === 'event') {
                // ACP ready is queue-level, not a turn counter. Other notices
                // can be retries, aborts, truncation or undispatched prompts.
                const event = record(body.data)
                if (event.type === 'message' && event.message === 'Session aborted'
                    && onlyKeys(event, ['type', 'message']) && readyAfterTurn) {
                    // Archiving an idle DSH wrapper can append this notice even
                    // though no model turn was interrupted. Never copy it into
                    // the branch. A native interrupted turn still fails proof.
                    continue
                }
                if (event.type !== 'ready' || !onlyKeys(event, ['type'])) unsupported()
                readyAfterTurn = !!turn && turn.openCalls.size === 0 && !!turn.output.at(-1)?.join('').trim()
            } else {
                readyAfterTurn = false
                if (body.type !== AGENT_MESSAGE_PAYLOAD_TYPE || record(envelope.meta).sentFrom !== 'cli' || !turn) unsupported()
                const data = record(body.data)
                switch (data.type) {
                    case 'message':
                    case 'reasoning': {
                        if (!onlyKeys(data, ['type', 'message', 'id', 'live', 'streamSnapshot'])
                            || data.live !== undefined || (data.streamSnapshot !== undefined && data.streamSnapshot !== true)
                            || typeof data.message !== 'string') unsupported()
                        if (data.id !== undefined) {
                            const id = text(data.id)
                            if (streamIds.has(id)) unsupported()
                            streamIds.add(id)
                        }
                        if (data.type === 'message') turn.output.at(-1)!.push(data.message)
                        break
                    }
                    case 'tool-call': {
                        const id = text(data.callId)
                        if (id.length > 256 || callIds.has(id) || turn.toolCallIds.length >= 512) unsupported()
                        callIds.add(id)
                        turn.toolCallIds.push(id)
                        turn.openCalls.add(id)
                        turn.output.push([])
                        break
                    }
                    case 'tool-call-result':
                        if (!turn.openCalls.delete(text(data.callId))) unsupported()
                        break
                    case 'token_count':
                        break
                    default:
                        unsupported()
                }
            }
        } else {
            unsupported()
        }
        invoked.push(row)
    }
    finishTurn()
    if (cut === undefined || !keptTurnCount) throw new Error('No completed DSH turn before the selected HAPI user message')
    return { turns, keptTurnCount, prefix: invoked.slice(0, cut) }
}
