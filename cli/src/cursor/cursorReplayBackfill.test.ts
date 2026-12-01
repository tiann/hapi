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

    it('falls back to the last occurrence of the newest known turn when counts drift', () => {
        // A retried prompt that Cursor stored once: hub counted b twice.
        const drift = { ...checkpointFor('a', 'b', 'b') }
        expect(selectCursorReplayBackfill(turns, drift, CHAT)).toMatchObject({ publishFrom: 2, reason: 'anchor' })
    })

    it('publishes nothing when the newest known turn is not in the replay', () => {
        expect(selectCursorReplayBackfill(turns, checkpointFor('a', 'never stored'), CHAT))
            .toMatchObject({ publishFrom: null, reason: 'mismatch' })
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

        await expect(publishCursorReplayTurns({ client, chatId: CHAT, turns, from: 0, skipHashes: [] })).resolves.toBe(1)

        expect(sent[0]).toEqual({ role: 'user', body: 'run the tests', localId: 'cursor-replay:chat-1:0:user' })
        const agentMessages = sent.slice(1)
        expect(agentMessages.map((message) => message.localId))
            .toEqual(agentMessages.map((_, n) => `cursor-replay:chat-1:0:agent:${n}`))
        const serialized = JSON.stringify(agentMessages)
        expect(serialized).toContain('All tests pass.')
        expect(serialized).toContain('cursor-replay:chat-1:replay-0-1')
        expect(serialized).not.toContain('should not be shown')
    })

    it('skips turns whose text the hub already shows as a prompt', async () => {
        const { client, sent } = makeClient()
        const turns = segmentCursorReplay(replayOf('from phone', 'from terminal'))
        await publishCursorReplayTurns({
            client,
            chatId: CHAT,
            turns,
            from: 0,
            skipHashes: [turns[0].userHash]
        })
        expect(sent.filter((message) => message.role === 'user').map((message) => message.body)).toEqual(['from terminal'])
        expect(sent.every((message) => message.localId?.startsWith('cursor-replay:chat-1:1:'))).toBe(true)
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

    it('does not record prompts for a chat without a checkpoint', () => {
        const { client } = makeClient()
        recordCursorPromptTurn(client, CHAT, [{ type: 'text', text: 'r1' }])
        expect(client.updateMetadata).not.toHaveBeenCalled()
    })
})
