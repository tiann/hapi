import { describe, it, expect, vi } from 'vitest'

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

const { convertZCodeEvent } = await import('./zcodeEventConverter')

describe('convertZCodeEvent', () => {
    describe('deltas', () => {
        it('maps reasoning_delta to a live reasoning message', () => {
            expect(convertZCodeEvent({ kind: 'reasoning_delta', delta: 'thinking...', done: false }))
                .toEqual([{ type: 'reasoning', text: 'thinking...', live: true }])
        })

        it('maps a finished reasoning_delta (done) to live:false', () => {
            expect(convertZCodeEvent({ kind: 'reasoning_delta', delta: 'x', done: true }))
                .toEqual([{ type: 'reasoning', text: 'x', live: false }])
        })

        it('maps text_delta to a live text message', () => {
            expect(convertZCodeEvent({ kind: 'text_delta', delta: 'pong', done: false }))
                .toEqual([{ type: 'text', text: 'pong', live: true }])
        })

        it('skips empty deltas', () => {
            expect(convertZCodeEvent({ kind: 'reasoning_delta', delta: '', done: false })).toEqual([])
            expect(convertZCodeEvent({ kind: 'text_delta', delta: '', done: false })).toEqual([])
        })
    })

    describe('tool calls', () => {
        it('maps tool_call to an in_progress tool_call message', () => {
            const input = { file_path: '/tmp/hello.txt', content: 'hi' }
            expect(convertZCodeEvent({
                kind: 'tool_call', toolCallId: 'call_1', toolName: 'Write', input,
            })).toEqual([{
                type: 'tool_call', id: 'call_1', name: 'Write', input, status: 'in_progress',
            }])
        })

        it('maps a successful result to a completed tool_result', () => {
            expect(convertZCodeEvent({
                kind: 'result', toolCallId: 'call_1',
                result: { success: true, content: 'File created successfully' },
            })).toEqual([{
                type: 'tool_result', id: 'call_1', output: 'File created successfully', status: 'completed',
            }])
        })

        it('maps a failed result to a failed tool_result', () => {
            const r = convertZCodeEvent({
                kind: 'result', toolCallId: 'call_1',
                result: { success: false, content: 'boom' },
            })
            expect(r).toEqual([{ type: 'tool_result', id: 'call_1', output: 'boom', status: 'failed' }])
        })

        it('passes through a non-object result verbatim', () => {
            expect(convertZCodeEvent({ kind: 'result', toolCallId: 'call_1', result: 'plain' }))
                .toEqual([{ type: 'tool_result', id: 'call_1', output: 'plain', status: 'completed' }])
        })

        it('skips tool_call without id or name', () => {
            expect(convertZCodeEvent({ kind: 'tool_call', toolCallId: '', toolName: 'Write' })).toEqual([])
        })

        it('skips the rest of the tool lifecycle (input streaming, scheduling, batch, anchor)', () => {
            expect(convertZCodeEvent({ kind: 'tool_input_start', toolCallId: 'c', toolName: 'Bash' })).toEqual([])
            expect(convertZCodeEvent({ kind: 'tool_input_delta', toolCallId: 'c', delta: '{"command"' })).toEqual([])
            expect(convertZCodeEvent({ kind: 'tool_input_end', toolCallId: 'c' })).toEqual([])
            expect(convertZCodeEvent({ kind: 'scheduled', toolCallId: 'c', toolName: 'Bash' })).toEqual([])
            expect(convertZCodeEvent({ kind: 'started', toolCallId: 'c', toolName: 'Bash' })).toEqual([])
            expect(convertZCodeEvent({ kind: 'batch', toolCallIds: ['c'], successCount: 1, errorCount: 0 })).toEqual([])
            expect(convertZCodeEvent({ kind: 'tool_result', toolCallId: 'c', anchorId: 'a' })).toEqual([])
        })
    })

    describe('kindless turn events', () => {
        it('emits turn_complete on a terminal stopReason', () => {
            expect(convertZCodeEvent({ content: 'Ran echo hello', stopReason: 'stop' }))
                .toEqual([{ type: 'turn_complete', stopReason: 'stop' }])
        })

        it('skips turn_complete on the intermediate tool-calls stopReason', () => {
            expect(convertZCodeEvent({ content: '', stopReason: 'tool-calls' })).toEqual([])
            expect(convertZCodeEvent({ content: '', stopReason: 'tool_use' })).toEqual([])
        })

        it('emits usage on the turn-summary (response + tokenCount)', () => {
            expect(convertZCodeEvent({
                response: 'Ran echo hello',
                tokenCount: 63398,
                usage: { inputTokens: 63305, outputTokens: 93, totalTokens: 63398, reasoningTokens: 15 },
            })).toEqual([{
                type: 'usage',
                inputTokens: 63305,
                outputTokens: 93,
                totalTokens: 63398,
                thoughtTokens: 15,
            }])
        })

        it('skips a zero-usage turn-summary', () => {
            expect(convertZCodeEvent({
                response: 'x', tokenCount: 0, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            })).toEqual([])
        })

        it('skips title events', () => {
            expect(convertZCodeEvent({
                title: 'Run echo hello via Bash', previousTitle: 'Use the Bash tool...', source: 'generated',
            })).toEqual([])
        })

        it('ignores context-info and model-request payloads', () => {
            expect(convertZCodeEvent({ messageCount: 10, providerId: 'qwen-local', modelId: 'qwen4-v100', toolCount: 90, iteration: 0 })).toEqual([])
            expect(convertZCodeEvent({ baseURL: 'http://x', providerId: 'qwen-local', requestId: 'r' })).toEqual([])
        })
    })
})
describe('convertZCodeEvent — TodoWrite plan mirror (P6/P2)', () => {
    it('emits tool_call + plan for a TodoWrite call', () => {
        const out = convertZCodeEvent({
            kind: 'tool_call',
            toolCallId: 'call_t1',
            toolName: 'TodoWrite',
            input: {
                todos: [
                    { id: 't1', content: 'alpha', status: 'in_progress', priority: 'high' },
                    { content: 'beta', status: 'completed' },
                    { content: 'gamma' },
                ],
            },
        })
        expect(out).toHaveLength(2)
        expect(out[0]).toEqual({
            type: 'tool_call', id: 'call_t1', name: 'TodoWrite',
            input: { todos: expect.any(Array) }, status: 'in_progress',
        })
        expect(out[1]).toEqual({
            type: 'plan',
            items: [
                { id: 't1', content: 'alpha', priority: 'high', status: 'in_progress' },
                { content: 'beta', priority: 'medium', status: 'completed' },
                { content: 'gamma', priority: 'medium', status: 'pending' },
            ],
        })
    })

    it('defaults malformed priorities and statuses', () => {
        const out = convertZCodeEvent({
            kind: 'tool_call', toolCallId: 'c', toolName: 'TodoWrite',
            input: { todos: [{ content: 'x', status: 'weird', priority: 'urgent' }] },
        })
        expect(out).toHaveLength(2)
        expect(out[1]).toEqual({ type: 'plan', items: [{ content: 'x', priority: 'medium', status: 'pending' }] })
    })

    it('stays tool_call-only when the todos field is missing or malformed', () => {
        expect(convertZCodeEvent({
            kind: 'tool_call', toolCallId: 'c', toolName: 'TodoWrite', input: {},
        })).toEqual([{ type: 'tool_call', id: 'c', name: 'TodoWrite', input: {}, status: 'in_progress' }])
        expect(convertZCodeEvent({
            kind: 'tool_call', toolCallId: 'c', toolName: 'TodoWrite', input: { todos: 'nope' },
        })).toHaveLength(1)
        // non-TodoWrite tools never mirror
        expect(convertZCodeEvent({
            kind: 'tool_call', toolCallId: 'c', toolName: 'Write', input: { todos: [{ content: 'y' }] },
        })).toHaveLength(1)
    })

    it('skips entries without a string content', () => {
        const out = convertZCodeEvent({
            kind: 'tool_call', toolCallId: 'c', toolName: 'TodoWrite',
            input: { todos: [{ content: 42 }, null, { content: 'ok', status: 'cancelled' }] },
        })
        expect(out[1]).toEqual({ type: 'plan', items: [{ content: 'ok', priority: 'medium', status: 'cancelled' }] })
    })
})

describe('convertZCodeEvent — usage context passthrough (P6/P4a)', () => {
    it('passes contextTokens and contextWindow through on turn-summary usage', () => {
        expect(convertZCodeEvent({
            response: 'r', tokenCount: 5,
            usage: { inputTokens: 1, outputTokens: 2, contextTokens: 12345, contextWindow: 200000 },
        })).toEqual([{
            type: 'usage', inputTokens: 1, outputTokens: 2, totalTokens: 3,
            contextTokens: 12345, contextWindow: 200000,
        }])
    })
})
