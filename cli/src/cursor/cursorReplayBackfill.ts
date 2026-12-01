/**
 * Publish Cursor chat turns the hub has not seen, from the history `agent acp`
 * replays during `session/load` (e.g. turns typed in the terminal before a
 * remote takeover).
 *
 * The hub's view is tracked in `metadata.cursorReplayCheckpoint`: how many user
 * turns of this chat it shows and the hashes of the latest ones. Remote prompts
 * advance it as they are sent; a load publishes only the turns after a
 * position both agree on. Anything ambiguous publishes nothing, so a turn may
 * be missing from the hub but is never shown twice. Published messages carry
 * deterministic localIds, which the hub stores once per session.
 */
import { createHash } from 'node:crypto'
import type { Metadata } from '@hapi/protocol/schemas'
import { AcpMessageHandler } from '@/agent/backends/acp/AcpMessageHandler'
import { convertAgentMessage } from '@/agent/messageConverter'
import type { AgentMessage } from '@/agent/types'
import type { ApiSessionClient } from '@/api/apiSession'
import { logger } from '@/ui/logger'

export type CursorReplayCheckpoint = NonNullable<Metadata['cursorReplayCheckpoint']>

export const CURSOR_REPLAY_HASH_LIMIT = 32

type PromptBlock = { type: string; text?: string }

export type CursorReplayTurn = {
    /** User text as Cursor replayed it (display form). */
    userText: string
    userHash: string
    /** Agent-side updates of the turn, in replay order. */
    updates: unknown[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Hash of a user turn: normalized text plus the kinds of non-text blocks. */
export function hashCursorUserTurn(blocks: readonly PromptBlock[]): string {
    const text = blocks
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text as string)
        .join('\n')
        .replace(/\s+/g, ' ')
        .trim()
    const others = blocks
        .filter((block) => block.type !== 'text')
        .map((block) => block.type)
        .sort()
        .join(',')
    return createHash('sha256').update(`${text}\u0000${others}`).digest('hex').slice(0, 32)
}

/** Split a replay into user turns; each starts at a user_message_chunk. */
export function segmentCursorReplay(updates: readonly unknown[]): CursorReplayTurn[] {
    const turns: Array<{ blocks: PromptBlock[]; updates: unknown[] }> = []
    let current: { blocks: PromptBlock[]; updates: unknown[] } | null = null
    for (const update of updates) {
        if (!isRecord(update)) continue
        if (update.sessionUpdate === 'user_message_chunk') {
            if (!current || current.updates.length > 0) {
                current = { blocks: [], updates: [] }
                turns.push(current)
            }
            const content = update.content
            if (isRecord(content) && typeof content.type === 'string') {
                current.blocks.push({
                    type: content.type,
                    ...(typeof content.text === 'string' ? { text: content.text } : {})
                })
            }
            continue
        }
        // Updates before the first user turn (commands, modes) are not history.
        current?.updates.push(update)
    }
    return turns.map((turn) => {
        const text = turn.blocks
            .filter((block) => block.type === 'text' && block.text)
            .map((block) => block.text)
            .join('\n')
            .trim()
        const attachments = turn.blocks.filter((block) => block.type !== 'text').length
        return {
            userText: text || (attachments > 0 ? '[image]' : ''),
            userHash: hashCursorUserTurn(turn.blocks),
            updates: turn.updates
        }
    })
}

export function emptyCursorReplayCheckpoint(chatId: string): CursorReplayCheckpoint {
    return { chatId, turns: 0, userTextHashes: [] }
}

function checkpointForTurns(chatId: string, hashes: readonly string[]): CursorReplayCheckpoint {
    return { chatId, turns: hashes.length, userTextHashes: hashes.slice(-CURSOR_REPLAY_HASH_LIMIT) }
}

export type CursorReplaySelection = {
    /** First turn index to publish, or null to publish nothing. */
    publishFrom: number | null
    reason: 'fresh' | 'exact' | 'anchor' | 'no-checkpoint' | 'mismatch' | 'up-to-date'
    /** Checkpoint describing the hub once the selection is published. */
    next: CursorReplayCheckpoint
}

export function selectCursorReplayBackfill(
    turns: readonly CursorReplayTurn[],
    checkpoint: CursorReplayCheckpoint | null | undefined,
    chatId: string
): CursorReplaySelection {
    const hashes = turns.map((turn) => turn.userHash)
    const next = checkpointForTurns(chatId, hashes)
    if (!checkpoint || checkpoint.chatId !== chatId) {
        // Unknown hub state (older session, lost metadata): adopt, never guess.
        return { publishFrom: null, reason: 'no-checkpoint', next }
    }
    const known = checkpoint.userTextHashes
    let publishFrom: number | null = null
    let reason: CursorReplaySelection['reason'] = 'mismatch'
    if (checkpoint.turns === 0 && known.length === 0) {
        publishFrom = 0
        reason = 'fresh'
    } else if (
        checkpoint.turns <= hashes.length
        && known.length === Math.min(checkpoint.turns, CURSOR_REPLAY_HASH_LIMIT)
        && known.every((hash, index) => hashes[checkpoint.turns - known.length + index] === hash)
    ) {
        publishFrom = checkpoint.turns
        reason = 'exact'
    } else if (known.length > 0) {
        // Count drifted (e.g. a retried prompt Cursor stored once or twice):
        // continue after the last occurrence of the newest turn the hub shows.
        const anchor = hashes.lastIndexOf(known[known.length - 1])
        if (anchor >= 0) {
            publishFrom = anchor + 1
            reason = 'anchor'
        }
    }
    if (publishFrom !== null && publishFrom >= turns.length) {
        return { publishFrom: null, reason: 'up-to-date', next }
    }
    return { publishFrom, reason, next }
}

type BackfillClient = Pick<ApiSessionClient, 'sendUserMessage' | 'sendAgentMessage'>

/** Agent output of one replayed turn as hub messages (text and tools only). */
export async function convertCursorReplayTurn(turn: CursorReplayTurn, toolIdPrefix: string): Promise<unknown[]> {
    const messages: AgentMessage[] = []
    const handler = new AcpMessageHandler((message) => messages.push(message), { flavor: 'cursor', textIdleFlushMs: 0 })
    for (const update of turn.updates) {
        await handler.handleUpdate(update)
    }
    handler.drainBuffers()
    const converted: unknown[] = []
    for (const message of messages) {
        let kept: AgentMessage
        if (message.type === 'text') {
            if (!message.text.trim()) continue
            kept = { type: 'text', text: message.text }
        } else if (message.type === 'tool_call' || message.type === 'tool_result') {
            kept = { ...message, id: `${toolIdPrefix}${message.id}` }
        } else {
            // Reasoning, plans and usage of past turns are not replayed.
            continue
        }
        const body = convertAgentMessage(kept)
        if (body) converted.push(body)
    }
    return converted
}

/**
 * Send turns[from..] to the hub, skipping turns whose user text matches a
 * prompt the hub already shows (`skipHashes`).
 */
export async function publishCursorReplayTurns(options: {
    client: BackfillClient
    chatId: string
    turns: readonly CursorReplayTurn[]
    from: number
    skipHashes: readonly string[]
}): Promise<number> {
    const skip = new Set(options.skipHashes)
    let published = 0
    for (let index = options.from; index < options.turns.length; index += 1) {
        const turn = options.turns[index]
        if (skip.has(turn.userHash) || !turn.userText) continue
        const localIdBase = `cursor-replay:${options.chatId}:${index}`
        options.client.sendUserMessage(turn.userText, undefined, `${localIdBase}:user`)
        const bodies = await convertCursorReplayTurn(turn, `cursor-replay:${options.chatId}:`)
        bodies.forEach((body, n) => options.client.sendAgentMessage(body, `${localIdBase}:agent:${n}`))
        published += 1
    }
    return published
}

export function readCursorReplayCheckpoint(
    client: Pick<ApiSessionClient, 'getMetadata'>,
    chatId: string
): CursorReplayCheckpoint | null {
    const checkpoint = client.getMetadata()?.cursorReplayCheckpoint
    return checkpoint && checkpoint.chatId === chatId ? checkpoint : null
}

export function writeCursorReplayCheckpoint(
    client: Pick<ApiSessionClient, 'updateMetadata'>,
    checkpoint: CursorReplayCheckpoint
): void {
    client.updateMetadata((metadata) => ({ ...metadata, cursorReplayCheckpoint: checkpoint }))
}

/** A prompt HAPI sends over ACP becomes a turn the hub already shows. */
export function recordCursorPromptTurn(
    client: Pick<ApiSessionClient, 'getMetadata' | 'updateMetadata'>,
    chatId: string | null | undefined,
    blocks: readonly PromptBlock[]
): void {
    if (!chatId || !readCursorReplayCheckpoint(client, chatId)) return
    const hash = hashCursorUserTurn(blocks)
    client.updateMetadata((metadata) => {
        const current = metadata.cursorReplayCheckpoint
        if (!current || current.chatId !== chatId) return metadata
        return {
            ...metadata,
            cursorReplayCheckpoint: {
                chatId,
                turns: current.turns + 1,
                userTextHashes: [...current.userTextHashes, hash].slice(-CURSOR_REPLAY_HASH_LIMIT)
            }
        }
    })
}

/** Publish what the hub lacks from a session/load replay, then move the checkpoint. */
export async function backfillCursorReplay(options: {
    client: Pick<ApiSessionClient, 'getMetadata' | 'updateMetadata' | 'sendUserMessage' | 'sendAgentMessage'>
    chatId: string
    updates: readonly unknown[]
}): Promise<CursorReplaySelection & { published: number }> {
    const turns = segmentCursorReplay(options.updates)
    const checkpoint = readCursorReplayCheckpoint(options.client, options.chatId)
    const selection = selectCursorReplayBackfill(turns, checkpoint, options.chatId)
    let published = 0
    if (selection.publishFrom !== null) {
        published = await publishCursorReplayTurns({
            client: options.client,
            chatId: options.chatId,
            turns,
            from: selection.publishFrom,
            skipHashes: checkpoint?.userTextHashes ?? []
        })
    }
    writeCursorReplayCheckpoint(options.client, selection.next)
    logger.debug(`[cursor-acp] replay backfill for ${options.chatId}: ${selection.reason}, ${turns.length} turns, published ${published}`)
    return { ...selection, published }
}
