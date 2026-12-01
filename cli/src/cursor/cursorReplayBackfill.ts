/**
 * Publish Cursor chat turns the hub has not seen, from the history `agent acp`
 * replays during `session/load` (e.g. turns typed in the terminal before a
 * remote takeover).
 *
 * The hub's view is tracked in `metadata.cursorReplayCheckpoint`: how many user
 * turns of this chat it shows and the hashes of the latest ones. Remote prompts
 * advance it once Cursor has them; a load publishes the turns after the
 * hub's latest prompts, found by count or, if the count drifted, in order.
 * When they cannot be found it publishes nothing and keeps the checkpoint.
 * Published messages carry deterministic localIds (one per tool call), which
 * the hub stores once per session.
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

/**
 * Match the hub's latest prompts (`known`, oldest first) in order inside the
 * replay, starting the search at `from`. A prompt the hub counted twice in a
 * row may match one stored turn (a retried prompt Cursor kept once). Returns
 * the replay index of the last match, or null when some prompt is missing.
 */
function matchKnownInOrder(hashes: readonly string[], known: readonly string[], from: number): number | null {
    let position = from
    let last: number | null = null
    for (let j = 0; j < known.length; j += 1) {
        let found = -1
        for (let i = position; i < hashes.length; i += 1) {
            if (hashes[i] === known[j]) {
                found = i
                break
            }
        }
        if (found < 0) {
            if (j > 0 && known[j] === known[j - 1] && last !== null) continue
            return null
        }
        last = found
        position = found + 1
    }
    return last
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
    const expectedStart = checkpoint.turns - known.length
    if (checkpoint.turns === 0 && known.length === 0) {
        publishFrom = 0
        reason = 'fresh'
    } else if (
        checkpoint.turns <= hashes.length
        && known.length === Math.min(checkpoint.turns, CURSOR_REPLAY_HASH_LIMIT)
        && known.every((hash, index) => hashes[expectedStart + index] === hash)
    ) {
        // Every turn after the hub's last one is new, even one whose text
        // repeats an earlier prompt.
        publishFrom = checkpoint.turns
        reason = 'exact'
    } else if (known.length > 0) {
        // The count drifted (e.g. Cursor stored a retried prompt once). Find
        // the hub's prompts in order, starting as close as possible to where
        // the count puts them, and publish what follows the last one. Turns
        // between matched prompts are Cursor's own copies, already shown.
        for (let distance = 0; distance <= hashes.length + Math.abs(expectedStart); distance += 1) {
            const candidates = distance === 0 ? [expectedStart] : [expectedStart - distance, expectedStart + distance]
            for (const from of candidates) {
                if (from < 0 || from >= hashes.length) continue
                const last = matchKnownInOrder(hashes, known, from)
                if (last !== null) {
                    publishFrom = last + 1
                    reason = 'anchor'
                    break
                }
            }
            if (publishFrom !== null) break
        }
    }
    if (publishFrom === null && reason === 'mismatch') {
        // Cannot tell which turns the hub shows: publish nothing and keep the
        // last verified checkpoint rather than marking the replay as shown.
        return { publishFrom: null, reason, next: checkpoint }
    }
    if (publishFrom !== null && publishFrom >= turns.length) {
        return { publishFrom: null, reason: 'up-to-date', next }
    }
    return { publishFrom, reason, next }
}

type BackfillClient = Pick<ApiSessionClient, 'sendUserMessage' | 'sendAgentMessage'>

export type CursorReplayAgentMessage = {
    /** Stable within the turn: `text:<n>`, `tool:<id>` or `tool-result:<id>`. */
    key: string
    body: unknown
}

/**
 * Agent output of one replayed turn as hub messages (text and tools only).
 * Cursor replays several snapshots of one tool call; they are merged into a
 * single call (and a single result) with keys that do not depend on how many
 * snapshots arrived, so a repeated replay maps onto the same hub messages.
 */
export async function convertCursorReplayTurn(turn: CursorReplayTurn, toolIdPrefix: string): Promise<CursorReplayAgentMessage[]> {
    const messages: AgentMessage[] = []
    const handler = new AcpMessageHandler((message) => messages.push(message), { flavor: 'cursor', textIdleFlushMs: 0 })
    for (const update of turn.updates) {
        await handler.handleUpdate(update)
    }
    handler.drainBuffers()
    const ordered: Array<{ key: string; message: AgentMessage }> = []
    const byKey = new Map<string, { key: string; message: AgentMessage }>()
    let texts = 0
    for (const message of messages) {
        if (message.type === 'text') {
            if (!message.text.trim()) continue
            ordered.push({ key: `text:${texts}`, message: { type: 'text', text: message.text } })
            texts += 1
        } else if (message.type === 'tool_call' || message.type === 'tool_result') {
            const id = `${toolIdPrefix}${message.id}`
            const key = `${message.type === 'tool_call' ? 'tool' : 'tool-result'}:${message.id}`
            const existing = byKey.get(key)
            if (existing) {
                // Later snapshots carry the newer status/output; keep earlier fields they omit.
                const merged: Record<string, unknown> = { ...existing.message }
                for (const [field, value] of Object.entries(message)) {
                    if (value !== undefined) merged[field] = value
                }
                existing.message = { ...merged, id } as AgentMessage
            } else {
                const entry = { key, message: { ...message, id } as AgentMessage }
                byKey.set(key, entry)
                ordered.push(entry)
            }
        }
        // Reasoning, plans and usage of past turns are not replayed.
    }
    // A finished call is shown finished, as it was live.
    for (const entry of ordered) {
        if (entry.message.type !== 'tool_call') continue
        const result = byKey.get(`tool-result:${entry.key.slice('tool:'.length)}`)
        if (result?.message.type === 'tool_result') {
            entry.message = { ...entry.message, status: result.message.status }
        }
    }
    const converted: CursorReplayAgentMessage[] = []
    for (const { key, message } of ordered) {
        const body = convertAgentMessage(message)
        if (body) converted.push({ key, body })
    }
    return converted
}

/** Send turns[from..] to the hub with localIds that depend only on the turn and its content. */
export async function publishCursorReplayTurns(options: {
    client: BackfillClient
    chatId: string
    turns: readonly CursorReplayTurn[]
    from: number
}): Promise<number> {
    let published = 0
    for (let index = options.from; index < options.turns.length; index += 1) {
        const turn = options.turns[index]
        if (!turn.userText) continue
        const localIdBase = `cursor-replay:${options.chatId}:${index}`
        options.client.sendUserMessage(turn.userText, undefined, `${localIdBase}:user`)
        const bodies = await convertCursorReplayTurn(turn, `cursor-replay:${options.chatId}:`)
        for (const { key, body } of bodies) {
            options.client.sendAgentMessage(body, `${localIdBase}:agent:${key}`)
        }
        published += 1
    }
    return published
}

/**
 * The checkpoint this process last queued for a client. Metadata writes reach
 * `getMetadata()` only after the hub acknowledges them, so a takeover right
 * after a fresh chat queued its empty checkpoint would otherwise look like a
 * session without one (and hide the terminal history for good).
 */
const queuedCheckpoints = new WeakMap<object, CursorReplayCheckpoint>()

function advanceCheckpoint(current: CursorReplayCheckpoint, hash: string): CursorReplayCheckpoint {
    return {
        chatId: current.chatId,
        turns: current.turns + 1,
        userTextHashes: [...current.userTextHashes, hash].slice(-CURSOR_REPLAY_HASH_LIMIT)
    }
}

/** This process's latest queued checkpoint for the chat, else the hub's. */
export function readCursorReplayCheckpoint(
    client: Pick<ApiSessionClient, 'getMetadata'>,
    chatId: string
): CursorReplayCheckpoint | null {
    const queued = queuedCheckpoints.get(client)
    if (queued) return queued.chatId === chatId ? queued : null
    const checkpoint = client.getMetadata()?.cursorReplayCheckpoint
    return checkpoint && checkpoint.chatId === chatId ? checkpoint : null
}

export function writeCursorReplayCheckpoint(
    client: Pick<ApiSessionClient, 'updateMetadata'>,
    checkpoint: CursorReplayCheckpoint
): void {
    queuedCheckpoints.set(client, checkpoint)
    client.updateMetadata((metadata) => ({ ...metadata, cursorReplayCheckpoint: checkpoint }))
}

/**
 * A prompt Cursor stored becomes a turn the hub already shows. Call it only
 * on evidence Cursor has the turn (output for a prompt, or an accepted
 * steer), not when it is merely sent. The hub copy is advanced inside the
 * metadata updater, which runs after this process's earlier writes even
 * before the hub acknowledged them; the queued copy is advanced alongside.
 */
export function recordCursorPromptTurn(
    client: Pick<ApiSessionClient, 'updateMetadata'>,
    chatId: string | null | undefined,
    blocks: readonly PromptBlock[]
): void {
    if (!chatId) return
    const hash = hashCursorUserTurn(blocks)
    const queued = queuedCheckpoints.get(client)
    if (queued && queued.chatId === chatId) {
        queuedCheckpoints.set(client, advanceCheckpoint(queued, hash))
    }
    client.updateMetadata((metadata) => {
        const current = metadata.cursorReplayCheckpoint
        if (!current || current.chatId !== chatId) return metadata
        return { ...metadata, cursorReplayCheckpoint: advanceCheckpoint(current, hash) }
    })
}

/**
 * Publish what the hub lacks from a session/load replay, then move the
 * checkpoint. The checkpoint moves past published turns only once the hub
 * confirms it stored them; otherwise it stays, and the next load publishes
 * them again under the same localIds (stored once by the hub).
 */
export async function backfillCursorReplay(options: {
    client: Pick<ApiSessionClient,
        'getMetadata' | 'updateMetadata' | 'sendUserMessage' | 'sendAgentMessage' | 'getDeliveryEpoch' | 'confirmDeliveredSince'>
    chatId: string
    updates: readonly unknown[]
}): Promise<CursorReplaySelection & { published: number; confirmed: boolean }> {
    const turns = segmentCursorReplay(options.updates)
    const checkpoint = readCursorReplayCheckpoint(options.client, options.chatId)
    const selection = selectCursorReplayBackfill(turns, checkpoint, options.chatId)
    let published = 0
    let confirmed = true
    if (selection.publishFrom !== null) {
        const epoch = options.client.getDeliveryEpoch()
        published = await publishCursorReplayTurns({
            client: options.client,
            chatId: options.chatId,
            turns,
            from: selection.publishFrom
        })
        if (published > 0) {
            confirmed = await options.client.confirmDeliveredSince(epoch)
        }
    }
    if (confirmed) {
        writeCursorReplayCheckpoint(options.client, selection.next)
    } else {
        logger.debug(`[cursor-acp] replay backfill for ${options.chatId}: hub did not confirm ${published} turns; keeping the checkpoint`)
    }
    logger.debug(`[cursor-acp] replay backfill for ${options.chatId}: ${selection.reason}, ${turns.length} turns, published ${published}`)
    return { ...selection, published, confirmed }
}
