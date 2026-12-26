import { describe, expect, it } from 'vitest'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { reduceChatBlocks } from '@/chat/reducer'
import type { NormalizedMessage } from '@/chat/types'
import { buildMessageMetadataLabels } from '@/components/AssistantChat/messages/MessageMetadata'
import { aggregateResponseGroups } from '@/lib/assistant-runtime'
import type { DecryptedMessage } from '@/types/api'

type Row = { at: number; content: unknown; localId?: string }

/** A user row whose HAPI message id is its text. */
const user = (text: string, at: number): Row => ({ at, localId: text, content: { role: 'user', content: { type: 'text', text } } })
const codexData = (data: Record<string, unknown>, at: number): Row => ({ at, content: { role: 'agent', content: { type: 'codex', data } } })
const reply = (message: string, at: number, extra: Record<string, unknown> = {}) => codexData({ type: 'message', message, ...extra }, at)
const agySummary = (at: number, segments?: unknown) => codexData({
    type: 'round-summary',
    summary: {
        provider: 'agy', model: 'gemini', agy_usage: { input_tokens: 100, output_tokens: 40 },
        duration_ms: 20_000, generation_ms: 1_000, generation_output_tokens: 40, ...(segments ? { segments } : {})
    }
}, at)

/** Footer text of each reply group, in transcript order. */
function footers(rows: Row[]): string[][] {
    const messages = rows
        .map((row, index) => normalizeDecryptedMessage({
            id: `m${index}`, seq: index + 1, localId: row.localId ?? null, createdAt: row.at, invokedAt: row.at, content: row.content
        } as DecryptedMessage))
        .filter((message): message is NormalizedMessage => message !== null)
    const { blocks } = reduceChatBlocks(messages, null)
    return [...aggregateResponseGroups(blocks).values()].map(buildMessageMetadataLabels)
}

const WHOLE = ['Model: gemini', 'Tokens: 100 in · 40 out', 'Whole turn: 20s · 40.0 tok/s']
const before = { duration_ms: 12_000, input_tokens: 60, output_tokens: 30, generation_ms: 500, generation_output_tokens: 30 }

describe('summary of a turn split by a steer', () => {
    it('gives each side its own numbers and names the totals as the whole turn', () => {
        expect(footers([
            user('go', 1_000), reply('one', 5_000), user('steer', 13_000), reply('two', 20_000),
            agySummary(21_000, [before, { steer_local_id: 'steer', duration_ms: 8_000 }])
        ])).toEqual([
            ['Model: gemini', 'Until steer: 12s · 60 in · 30 out · 60.0 tok/s'],
            // Nothing is made up for a value the agent did not report.
            [...WHOLE, 'Since steer: 8s']
        ])
    })

    it('places every segment by its steer, skipping one that got no reply', () => {
        expect(footers([
            user('go', 1_000), reply('one', 2_000), user('steer 1', 6_000), reply('two', 7_000),
            user('steer 2', 9_000), user('steer 3', 9_500), reply('three', 10_000),
            agySummary(11_000, [
                { duration_ms: 5_000 },
                { steer_local_id: 'steer 1', duration_ms: 3_000 },
                { steer_local_id: 'steer 2', duration_ms: 500 },
                { steer_local_id: 'steer 3', duration_ms: 1_500 }
            ])
        ])).toEqual([
            ['Model: gemini', 'Until steer: 5s'],
            ['Model: gemini', 'Until steer: 3s'],
            [...WHOLE, 'Since steer: 1.5s']
        ])
    })

    it.each([
        ['no segments', undefined],
        ['malformed segments', [{ duration_ms: 'x' }, { steer_local_id: 'second', duration_ms: 1 }]]
    ])('leaves the footer as it was with %s', (_name, segments) => {
        expect(footers([
            user('first', 1_000), reply('one', 2_000), user('second', 3_000), reply('two', 4_000), agySummary(5_000, segments)
        ])).toEqual([['Model: gemini', 'Tokens: 100 in · 40 out', 'Round: 20s · 40.0 tok/s']])
    })

    it('does not label an unrelated reply when the steer is not loaded', () => {
        expect(footers([
            user('other', 1_000), reply('one', 2_000), user('unknown', 3_000), reply('two', 4_000),
            agySummary(5_000, [before, { steer_local_id: 'steer', duration_ms: 8_000 }])
        ])).toHaveLength(1)
    })

    it('replaces the placeholder output count Claude streams before the steer', () => {
        const claude = (data: Record<string, unknown>, at: number): Row => ({ at, content: { role: 'agent', content: { type: 'output', data } } })
        const assistant = (id: string, outputTokens: number, at: number) => claude({
            type: 'assistant', uuid: id, message: {
                id, role: 'assistant', model: 'claude-haiku', content: [{ type: 'text', text: id }],
                usage: { input_tokens: 2, output_tokens: outputTokens }
            }
        }, at)
        expect(footers([
            user('go', 1_000), assistant('before', 6, 5_000), user('steer', 9_000), assistant('after', 2, 15_000),
            claude({
                type: 'system', subtype: 'turn_duration', uuid: 'end', durationMs: 15_000,
                resultSummary: {
                    usage: { input_tokens: 4, output_tokens: 8_000 }, num_turns: 2, duration_ms: 15_000,
                    generation_ms: 10_000, generation_output_tokens: 8_000,
                    segments: [
                        { duration_ms: 8_000, input_tokens: 2, output_tokens: 5_000, generation_ms: 5_000, generation_output_tokens: 5_000 },
                        { steer_local_id: 'steer', duration_ms: 7_000, input_tokens: 2, output_tokens: 3_000, generation_ms: 5_000, generation_output_tokens: 3_000 }
                    ]
                }
            }, 16_000)
        ])).toEqual([
            ['Model: claude-haiku', 'Until steer: 8s · 2 in · 5k out · 1000.0 tok/s'],
            ['Model: claude-haiku', 'Tokens: 8k (4 in · 8k out)', 'Whole turn: 15s · 2 turns · 800.0 tok/s', 'Since steer: 7s · 2 in · 3k out · 600.0 tok/s']
        ])
    })

    it('keeps the whole-turn totals on the last reply when no reply follows the final steer', () => {
        const turn = { turn_id: 'turn-1' }
        const tokens = (outputTokens: number, at: number) => codexData({
            type: 'token_count', flavor: 'codex', model: 'gpt', scope_role: 'parent', ...turn,
            info: { last: { inputTokens: 100, outputTokens, cachedInputTokens: 50 }, total: { inputTokens: 100, outputTokens } }
        }, at)
        expect(footers([
            user('go', 1_000), reply('one', 5_000, turn), tokens(30, 5_500), user('steer 1', 9_000),
            reply('two', 13_000, turn), tokens(50, 13_500), user('steer 2', 17_000),
            codexData({
                type: 'turn_duration', flavor: 'codex', durationMs: 16_000, generationMs: 9_000, generationOutputTokens: 80, ...turn,
                segments: [
                    { duration_ms: 8_000, output_tokens: 30, generation_ms: 5_000, generation_output_tokens: 30 },
                    { steer_local_id: 'steer 1', duration_ms: 4_000, output_tokens: 20, generation_ms: 3_000, generation_output_tokens: 20 },
                    { steer_local_id: 'steer 2', duration_ms: 4_000 }
                ]
            }, 18_000)
        ])).toEqual([
            ['Model: gpt', 'Tokens: 130 (100 in · 30 out)', 'Cached input: 50%', 'Until steer: 8s · 30 out · 6.0 tok/s'],
            ['Model: gpt', 'Tokens: 150 (100 in · 50 out)', 'Cached input: 50%', 'Round: 16s · 1 turn · 8.9 tok/s']
        ])
    })

    it('adds the segment to the per-request tokens Codex already shows', () => {
        const turn = { turn_id: 'turn-1' }
        const tokens = (outputTokens: number, at: number) => codexData({
            type: 'token_count', flavor: 'codex', model: 'gpt', scope_role: 'parent', ...turn,
            info: { last: { inputTokens: 100, outputTokens, cachedInputTokens: 50 }, total: { inputTokens: 100, outputTokens } }
        }, at)
        expect(footers([
            user('go', 1_000), reply('one', 5_000, turn), user('steer', 9_000), tokens(30, 9_500),
            reply('two', 15_000, turn), tokens(50, 15_500),
            codexData({
                type: 'turn_duration', flavor: 'codex', durationMs: 15_000, generationMs: 10_000, generationOutputTokens: 80, ...turn,
                segments: [
                    { duration_ms: 8_000, output_tokens: 30, generation_ms: 5_000, generation_output_tokens: 30 },
                    { steer_local_id: 'steer', duration_ms: 7_000, output_tokens: 50, generation_ms: 5_000, generation_output_tokens: 50 }
                ]
            }, 16_000)
        ])).toEqual([
            ['Model: gpt', 'Tokens: 130 (100 in · 30 out)', 'Cached input: 50%', 'Until steer: 8s · 30 out · 6.0 tok/s'],
            ['Model: gpt', 'Tokens: 150 (100 in · 50 out)', 'Cached input: 50%', 'Whole turn: 15s · 1 turn · 8.0 tok/s', 'Since steer: 7s · 50 out · 10.0 tok/s']
        ])
    })
})
