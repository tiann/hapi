import { describe, expect, it, vi } from 'vitest'
import type { Metadata } from '@hapi/protocol/schemas'
import {
    backfillCursorReplay,
    emptyCursorReplayCheckpoint,
    hashCursorUserTurn,
    publishCursorReplayTurns,
    recordCursorPromptTurn,
    segmentCursorReplay,
    selectCursorReplayBackfill,
    writeCursorReplayCheckpoint,
    type CursorReplayCheckpoint
} from './cursorReplayBackfill'

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() }
}))

const CHAT = 'chat-1'

const user = (text: string) => ({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } })
const answer = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const thought = (text: string) => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } })

/** Replay shaped like Cursor's replayConversationHistory: user chunk, then steps. */
function replayOf(...turns: string[]): unknown[] {
    return turns.flatMap((text, index) => [user(text), thought(`thinking ${index}`), answer(`answer to ${text}`)])
}

function checkpointFor(...texts: string[]): CursorReplayCheckpoint {
    return {
        chatId: CHAT,
        turns: texts.length,
        userTextHashes: texts.map((text) => hashCursorUserTurn([{ type: 'text', text }]))
    }
}

function makeClient(initial: Partial<Metadata> = {}) {
    let metadata = { path: '/work/project', host: 'h', ...initial } as Metadata
    const sent: Array<{ role: 'user' | 'agent'; body: unknown; localId?: string }> = []
    return {
        sent,
        metadata: () => metadata,
        client: {
            getMetadata: vi.fn(() => metadata),
            updateMetadata: vi.fn((handler: (current: Metadata) => Metadata) => {
                metadata = handler(metadata)
            }),
            getDeliveryEpoch: vi.fn(() => 0),
            confirmDeliveredSince: vi.fn(async (_epoch: number) => true),
            sendUserMessage: vi.fn((text: string, _meta?: unknown, localId?: string) => {
                sent.push({ role: 'user', body: text, localId })
            }),
            sendAgentMessage: vi.fn((body: unknown, localId?: string) => {
                sent.push({ role: 'agent', body, localId })
            })
        }
    }
}

describe('segmentCursorReplay', () => {
    it('splits on user turns, joins user chunks and ignores updates before the first turn', () => {
        const turns = segmentCursorReplay([
            { sessionUpdate: 'available_commands_update', availableCommands: [] },
            user('first'),
            answer('one'),
            user('second part A'),
            user('second part B'),
            { sessionUpdate: 'user_message_chunk', content: { type: 'image', data: 'x', mimeType: 'image/png' } },
            answer('two')
        ])
        expect(turns.map((turn) => turn.userText)).toEqual(['first', 'second part A\nsecond part B'])
        expect(turns[0].updates).toEqual([answer('one')])
        expect(turns[1].userHash).toBe(hashCursorUserTurn([
            { type: 'text', text: 'second part A' },
            { type: 'text', text: 'second part B' },
            { type: 'image' }
        ]))
    })

    it('keeps image-only turns with a placeholder', () => {
        const turns = segmentCursorReplay([
            { sessionUpdate: 'user_message_chunk', content: { type: 'image', data: 'x', mimeType: 'image/png' } },
            answer('looks like a cat')
        ])
        expect(turns).toHaveLength(1)
        expect(turns[0].userText).toBe('[image]')
    })

    it('hashes a sent prompt and its replayed text the same despite whitespace', () => {
        const [turn] = segmentCursorReplay([user('fix the  bug\n'), answer('done')])
        expect(hashCursorUserTurn([{ type: 'text', text: '  fix the bug' }])).toBe(turn.userHash)
        expect(hashCursorUserTurn([{ type: 'text', text: 'fix a bug' }])).not.toBe(turn.userHash)
    })
})

describe('selectCursorReplayBackfill', () => {
    const turns = segmentCursorReplay(replayOf('a', 'b', 'c', 'd'))

    it('publishes nothing without a checkpoint for this chat, and adopts the replay', () => {
        for (const checkpoint of [null, { ...checkpointFor('a'), chatId: 'other-chat' }]) {
            const selection = selectCursorReplayBackfill(turns, checkpoint, CHAT)
            expect(selection.publishFrom).toBeNull()
            expect(selection.reason).toBe('no-checkpoint')
            expect(selection.next).toEqual(checkpointFor('a', 'b', 'c', 'd'))
        }
    })

    it('publishes everything for a chat the hub has not shown yet', () => {
        expect(selectCursorReplayBackfill(turns, emptyCursorReplayCheckpoint(CHAT), CHAT))
            .toMatchObject({ publishFrom: 0, reason: 'fresh' })
    })

    it('publishes after an exact count and hash match', () => {
        expect(selectCursorReplayBackfill(turns, checkpointFor('a', 'b'), CHAT))
            .toMatchObject({ publishFrom: 2, reason: 'exact' })
    })

    it('reports up-to-date when the hub already shows every turn', () => {
        expect(selectCursorReplayBackfill(turns, checkpointFor('a', 'b', 'c', 'd'), CHAT))
            .toMatchObject({ publishFrom: null, reason: 'up-to-date' })
    })

    it('publishes a prompt repeated in the terminal after an exact match', () => {
        const repeated = segmentCursorReplay(replayOf('a', 'continue', 'continue'))
        expect(selectCursorReplayBackfill(repeated, checkpointFor('a', 'continue'), CHAT))
            .toMatchObject({ publishFrom: 2, reason: 'exact' })
    })

    it('matches the known prompts in order when counts drift', () => {
        // A retried prompt that Cursor stored once: hub counted b twice.
        expect(selectCursorReplayBackfill(turns, checkpointFor('a', 'b', 'b'), CHAT))
            .toMatchObject({ publishFrom: 2, reason: 'anchor' })
        // Cursor stored an extra copy of b between the hub's prompts.
        const extra = segmentCursorReplay(replayOf('a', 'b', 'b', 'c', 'd'))
        expect(selectCursorReplayBackfill(extra, checkpointFor('a', 'b', 'c'), CHAT))
            .toMatchObject({ publishFrom: 4, reason: 'anchor' })
    })

    it('anchors on the occurrence nearest the expected position, not the last one', () => {
        // Hub shows 'go' twice; the terminal later added 'go' again.
        const replay = segmentCursorReplay(replayOf('x', 'go', 'y', 'go', 'go'))
        const drift = { chatId: CHAT, turns: 5, userTextHashes: checkpointFor('x', 'go', 'y', 'go').userTextHashes }
        expect(selectCursorReplayBackfill(replay, drift, CHAT)).toMatchObject({ publishFrom: 4, reason: 'anchor' })
    })

    it('publishes nothing and keeps the checkpoint when the known turns are not in the replay', () => {
        const checkpoint = checkpointFor('a', 'never stored')
        expect(selectCursorReplayBackfill(turns, checkpoint, CHAT))
            .toEqual({ publishFrom: null, reason: 'mismatch', next: checkpoint })
    })
})

describe('publishCursorReplayTurns', () => {
    it('sends user and agent messages with deterministic localIds and no reasoning', async () => {
        const { client, sent } = makeClient()
        const turns = segmentCursorReplay([
            user('run the tests'),
            thought('should not be shown'),
            {
                sessionUpdate: 'tool_call',
                toolCallId: 'replay-0-1',
                title: 'Run tests',
                kind: 'execute',
                status: 'completed',
                rawInput: { command: 'bun test' }
            },
            answer('All tests pass.')
        ])

        await expect(publishCursorReplayTurns({ client, chatId: CHAT, turns, from: 0 })).resolves.toBe(1)

        expect(sent[0]).toEqual({ role: 'user', body: 'run the tests', localId: 'cursor-replay:chat-1:0:user' })
        const agentMessages = sent.slice(1)
        expect(agentMessages.map((message) => message.localId)).toEqual([
            'cursor-replay:chat-1:0:agent:tool:replay-0-1',
            'cursor-replay:chat-1:0:agent:text:0'
        ])
        const serialized = JSON.stringify(agentMessages)
        expect(serialized).toContain('All tests pass.')
        expect(serialized).toContain('cursor-replay:chat-1:replay-0-1')
        expect(serialized).not.toContain('should not be shown')
    })

    it('sends one tool call per id with stable localIds when Cursor replays several snapshots', async () => {
        const replay = [
            user('edit it'),
            { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit', kind: 'edit', status: 'pending', rawInput: { path: 'a.ts' } },
            { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress' },
            { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { ok: true } },
            answer('Done.')
        ]
        const runs = [makeClient(), makeClient()]
        for (const { client } of runs) {
            await publishCursorReplayTurns({ client, chatId: CHAT, turns: segmentCursorReplay(replay), from: 0 })
        }
        const [first, second] = runs.map(({ sent }) => sent)
        expect(second).toEqual(first)
        const localIds = first.map((message) => message.localId)
        expect(new Set(localIds).size).toBe(localIds.length)
        expect(first.slice(1)).toEqual([
            {
                role: 'agent',
                localId: 'cursor-replay:chat-1:0:agent:tool:t1',
                body: expect.objectContaining({
                    type: 'tool-call',
                    callId: 'cursor-replay:chat-1:t1',
                    input: { path: 'a.ts' },
                    status: 'completed'
                })
            },
            {
                role: 'agent',
                localId: 'cursor-replay:chat-1:0:agent:tool-result:t1',
                body: expect.objectContaining({ type: 'tool-call-result', callId: 'cursor-replay:chat-1:t1' })
            },
            { role: 'agent', localId: 'cursor-replay:chat-1:0:agent:text:0', body: expect.objectContaining({ message: 'Done.' }) }
        ])
    })
})

describe('backfillCursorReplay across handoffs', () => {
    it('publishes terminal turns once, then only turns added after remote prompts', async () => {
        const { client, sent, metadata } = makeClient({ cursorReplayCheckpoint: emptyCursorReplayCheckpoint(CHAT) })

        // 1. Started in the terminal, taken over from the phone.
        await backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1', 't2') })
        expect(sent.filter((m) => m.role === 'user').map((m) => m.body)).toEqual(['t1', 't2'])

        // Loading the same history again publishes nothing.
        sent.length = 0
        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1', 't2') }))
            .resolves.toMatchObject({ reason: 'up-to-date', published: 0 })
        expect(sent).toEqual([])

        // 2. Phone prompt r1, back to terminal for t3, then remote again.
        recordCursorPromptTurn(client, CHAT, [{ type: 'text', text: 'r1' }])
        expect(metadata().cursorReplayCheckpoint).toMatchObject({ turns: 3 })
        await backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1', 't2', 'r1', 't3') })
        expect(sent.filter((m) => m.role === 'user')).toEqual([
            { role: 'user', body: 't3', localId: 'cursor-replay:chat-1:3:user' }
        ])
        expect(metadata().cursorReplayCheckpoint).toEqual(checkpointFor('t1', 't2', 'r1', 't3'))
    })

    it('re-sends the same localIds if the checkpoint write was lost, so the hub keeps one copy', async () => {
        const first = makeClient({ cursorReplayCheckpoint: emptyCursorReplayCheckpoint(CHAT) })
        const second = makeClient({ cursorReplayCheckpoint: emptyCursorReplayCheckpoint(CHAT) })
        await backfillCursorReplay({ client: first.client, chatId: CHAT, updates: replayOf('t1') })
        await backfillCursorReplay({ client: second.client, chatId: CHAT, updates: replayOf('t1') })
        expect(second.sent.map((m) => m.localId)).toEqual(first.sent.map((m) => m.localId))
    })

    it('publishes a prompt typed again in the terminal after the same remote prompt', async () => {
        const { client, sent } = makeClient({ cursorReplayCheckpoint: emptyCursorReplayCheckpoint(CHAT) })
        recordCursorPromptTurn(client, CHAT, [{ type: 'text', text: 'continue' }])
        await backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('continue', 'continue') })
        expect(sent.filter((m) => m.role === 'user')).toEqual([
            { role: 'user', body: 'continue', localId: 'cursor-replay:chat-1:1:user' }
        ])
    })

    it('keeps the checkpoint after a mismatch so a later load can still match it', async () => {
        const { client, sent, metadata } = makeClient({ cursorReplayCheckpoint: checkpointFor('a', 'b') })
        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('x', 'y') }))
            .resolves.toMatchObject({ reason: 'mismatch', published: 0 })
        expect(metadata().cursorReplayCheckpoint).toEqual(checkpointFor('a', 'b'))
        await backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('a', 'b', 'c') })
        expect(sent.filter((m) => m.role === 'user').map((m) => m.body)).toEqual(['c'])
    })

    it('counts prompts sent while an earlier checkpoint write is unacknowledged', () => {
        // getMetadata lags until the hub acknowledges; updateMetadata handlers
        // run against the latest pending metadata.
        const acknowledged = { path: '/work/project', host: 'h', cursorReplayCheckpoint: emptyCursorReplayCheckpoint(CHAT) } as Metadata
        let pending = acknowledged
        const client = {
            getMetadata: vi.fn(() => acknowledged),
            updateMetadata: vi.fn((handler: (current: Metadata) => Metadata) => {
                pending = handler(pending)
            })
        }
        recordCursorPromptTurn(client, CHAT, [{ type: 'text', text: 'r1' }])
        recordCursorPromptTurn(client, CHAT, [{ type: 'text', text: 'r2' }])
        expect(pending.cursorReplayCheckpoint).toEqual(checkpointFor('r1', 'r2'))
        expect(client.getMetadata).not.toHaveBeenCalled()
    })

    it('publishes the terminal history on a takeover before the hub acknowledged the empty checkpoint', async () => {
        // getMetadata only changes once the hub acknowledges a write; here
        // nothing has been acknowledged yet.
        const acknowledged = { path: '/work/project', host: 'h' } as Metadata
        const sent: Array<{ body: unknown; localId?: string }> = []
        const client = {
            getMetadata: vi.fn(() => acknowledged),
            updateMetadata: vi.fn(),
            sendUserMessage: vi.fn((text: string, _meta?: unknown, localId?: string) => { sent.push({ body: text, localId }) }),
            getDeliveryEpoch: vi.fn(() => 0),
            confirmDeliveredSince: vi.fn(async () => true),
            sendAgentMessage: vi.fn()
        }
        writeCursorReplayCheckpoint(client, emptyCursorReplayCheckpoint(CHAT))

        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1', 't2') }))
            .resolves.toMatchObject({ reason: 'fresh', published: 2 })
        expect(sent.map((m) => m.body)).toEqual(['t1', 't2'])

        // Prompts queued after it advance the same pending copy.
        recordCursorPromptTurn(client, CHAT, [{ type: 'text', text: 'r1' }])
        sent.length = 0
        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1', 't2', 'r1', 't3') }))
            .resolves.toMatchObject({ reason: 'exact', published: 1 })
        expect(sent.map((m) => m.body)).toEqual(['t3'])
    })

    it('still treats a session that never had a checkpoint as unknown', async () => {
        const { client, sent } = makeClient()
        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1') }))
            .resolves.toMatchObject({ reason: 'no-checkpoint', published: 0 })
        expect(sent).toEqual([])
    })

    it('keeps the checkpoint until the hub confirms the published turns, then republishes the same rows', async () => {
        const { client, sent, metadata } = makeClient({ cursorReplayCheckpoint: emptyCursorReplayCheckpoint(CHAT) })
        // Connection dropped after the rows were emitted.
        client.confirmDeliveredSince.mockResolvedValueOnce(false)
        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1', 't2') }))
            .resolves.toMatchObject({ reason: 'fresh', published: 2, confirmed: false })
        expect(metadata().cursorReplayCheckpoint).toEqual(emptyCursorReplayCheckpoint(CHAT))
        const firstLocalIds = sent.map((m) => m.localId)

        // Next load: same turns again under the same localIds, now confirmed.
        sent.length = 0
        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1', 't2') }))
            .resolves.toMatchObject({ reason: 'fresh', published: 2, confirmed: true })
        expect(sent.map((m) => m.localId)).toEqual(firstLocalIds)
        expect(metadata().cursorReplayCheckpoint).toEqual(checkpointFor('t1', 't2'))
        expect(client.confirmDeliveredSince).toHaveBeenCalledWith(0)
    })

    it('does not wait for confirmation when nothing was published', async () => {
        const { client } = makeClient({ cursorReplayCheckpoint: checkpointFor('t1') })
        await expect(backfillCursorReplay({ client, chatId: CHAT, updates: replayOf('t1') }))
            .resolves.toMatchObject({ reason: 'up-to-date', confirmed: true })
        expect(client.confirmDeliveredSince).not.toHaveBeenCalled()
    })

    it('does not record prompts for a chat without a checkpoint', () => {
        const { client } = makeClient()
        recordCursorPromptTurn(client, CHAT, [{ type: 'text', text: 'r1' }])
        expect(client.updateMetadata.mock.calls.length).toBeLessThanOrEqual(1)
        expect(client.getMetadata()?.cursorReplayCheckpoint).toBeUndefined()
    })
})
