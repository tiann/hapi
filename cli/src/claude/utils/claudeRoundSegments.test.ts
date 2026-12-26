import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SDKMessage } from '../sdk/types'
import { ClaudeRoundSegments } from './claudeRoundSegments'

const assistant = (id: string, blocks: unknown[] = [{ type: 'text', text: id }], extra: object = {}) => ({
    type: 'assistant',
    // The stream reports a placeholder output count.
    message: { id, role: 'assistant', content: blocks, usage: { input_tokens: 2, cache_read_input_tokens: 100, output_tokens: 3 } },
    ...extra
}) as unknown as SDKMessage
const toolUse = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: {} })
const toolResult = (id: string) => ({
    type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }
}) as unknown as SDKMessage

describe('ClaudeRoundSegments', () => {
    let dir: string
    let transcript: string
    const writeTranscript = (tokens: Record<string, number>) => writeFileSync(transcript, Object.entries(tokens)
        .map(([id, output]) => JSON.stringify({ type: 'assistant', message: { id, usage: { output_tokens: output } } })).join('\n') + '\n')

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'hapi-round-segments-'))
        transcript = join(dir, 'session.jsonl')
    })
    afterEach(() => rmSync(dir, { recursive: true, force: true }))

    function steeredRound(): ClaudeRoundSegments {
        const round = new ClaudeRoundSegments()
        round.observe(assistant('m1', [toolUse('t1')]), 5_000)
        round.observe(toolResult('t1'), 11_000)
        round.noteSteer('steer', 11_000)
        round.observe(assistant('m2'), 15_000)
        return round
    }

    it('splits tokens and tool-free time at the steer', () => {
        writeTranscript({ m1: 400, m2: 300 })
        expect(steeredRound().settle({ endedAt: 15_000, durationMs: 14_000, outputTokens: 700 }, transcript)).toEqual([
            { duration_ms: 10_000, input_tokens: 102, output_tokens: 400, generation_ms: 4_000, generation_output_tokens: 400 },
            { steer_local_id: 'steer', duration_ms: 4_000, input_tokens: 102, output_tokens: 300, generation_ms: 4_000, generation_output_tokens: 300 }
        ])
    })

    it('closes the tool window on a standalone tool_result message too', () => {
        writeTranscript({ m1: 400, m2: 300 })
        const round = new ClaudeRoundSegments()
        round.observe(assistant('m1', [toolUse('t1')]), 5_000)
        round.observe({ type: 'tool_result', tool_use_id: 't1', content: 'ok' } as unknown as SDKMessage, 11_000)
        round.noteSteer('steer', 11_000)
        round.observe(assistant('m2'), 15_000)
        expect(round.settle({ endedAt: 15_000, durationMs: 14_000, outputTokens: 700 }, transcript)).toEqual([
            { duration_ms: 10_000, input_tokens: 102, output_tokens: 400, generation_ms: 4_000, generation_output_tokens: 400 },
            { steer_local_id: 'steer', duration_ms: 4_000, input_tokens: 102, output_tokens: 300, generation_ms: 4_000, generation_output_tokens: 300 }
        ])
    })

    it('takes the last segment from the round total while its row is not written yet', () => {
        writeTranscript({ m1: 400 })
        const segments = steeredRound().settle({ endedAt: 15_000, durationMs: 14_000, outputTokens: 700 }, transcript)
        expect(segments?.map((segment) => segment.output_tokens)).toEqual([400, 300])
    })

    it.each([
        ['an earlier message is missing', { m2: 300 }, 700],
        ['the counts do not add up to the round total', { m1: 400, m2: 300 }, 900],
        ['the round failed', { m1: 400, m2: 300 }, null]
    ])('keeps only the durations when %s', (_name, tokens, outputTokens) => {
        writeTranscript(tokens as Record<string, number>)
        expect(steeredRound().settle({ endedAt: 15_000, durationMs: 14_000, outputTokens }, transcript)).toEqual([
            { duration_ms: 10_000, input_tokens: 102 },
            { steer_local_id: 'steer', duration_ms: 4_000, input_tokens: 102 }
        ])
    })

    it('reports nothing for a round without a steer, or one a steer opened', () => {
        const plain = new ClaudeRoundSegments()
        plain.observe(assistant('m1'), 5_000)
        expect(plain.settle({ endedAt: 6_000, durationMs: 5_000, outputTokens: 10 }, transcript)).toBeNull()
        plain.noteSteer('steer', 6_100)
        plain.observe(assistant('m2'), 7_000)
        expect(plain.settle({ endedAt: 7_000, durationMs: 900, outputTokens: 10 }, transcript)).toBeNull()
    })

    it('drops a round its process never finished', () => {
        const round = steeredRound()
        round.reset()
        round.observe(assistant('m3'), 21_000)
        round.noteSteer('next', 22_000)
        round.observe(assistant('m4'), 23_000)
        expect(round.settle({ endedAt: 23_000, durationMs: 3_000, outputTokens: 10 }, transcript)).toEqual([
            { duration_ms: 2_000, input_tokens: 102 },
            { steer_local_id: 'next', duration_ms: 1_000, input_tokens: 102 }
        ])
    })

    it('ignores subagent messages', () => {
        writeTranscript({ m1: 400, m2: 300 })
        const round = steeredRound()
        round.observe(assistant('sub', undefined, { parent_tool_use_id: 'agent' }), 14_000)
        expect(round.settle({ endedAt: 15_000, durationMs: 14_000, outputTokens: 700 }, transcript)?.[1]).toMatchObject({ input_tokens: 102, output_tokens: 300 })
    })
})
