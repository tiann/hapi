import { describe, it, expect } from 'vitest'
import { convertRecordToWire, convertRecordsToWire, isUserVisibleRecord } from './backfillConverter'
import type { ZCodeMessageRecord } from './types'

function rec(o: Record<string, unknown>): ZCodeMessageRecord {
    return o as unknown as ZCodeMessageRecord
}

describe('backfillConverter', () => {
    it('converts a desktop-origin user prompt', () => {
        const m = convertRecordToWire(rec({
            info: { messageId: 'u1', role: 'user', time: { created: 1700000000000 }, metadata: { inputIntent: { inputOrigin: 'desktop' } } },
            parts: [{ type: 'text', text: 'hello world' }],
        }))
        expect(m).toEqual({
            messageId: 'u1',
            role: 'user',
            messages: [{ type: 'message', message: 'hello world' }],
            inputOrigin: 'desktop',
            createdAt: 1700000000000,
        })
    })

    it('walks assistant parts in order (reasoning/text/tool/result/compaction)', () => {
        const m = convertRecordToWire(rec({
            info: { messageId: 'a1', role: 'assistant', parentMessageId: 'u1', time: { created: 1700000000005 } },
            parts: [
                { type: 'step-start' },
                { type: 'reasoning', partId: 'p1', text: 'thinking' },
                { type: 'text', text: 'answer' },
                { type: 'tool', callId: 'c1', tool: 'Bash', state: { input: { command: 'ls' }, output: 'out', status: 'completed', title: 'List files' } },
                { type: 'compaction', metadata: { compactReason: 'context_limit' } },
                { type: 'step-finish' },
            ],
        }))
        expect(m?.role).toBe('assistant')
        expect(m?.parentMessageId).toBe('u1')
        expect(m?.createdAt).toBe(1700000000005)
        expect(m?.messages).toEqual([
            { type: 'reasoning', message: 'thinking', id: 'p1' },
            { type: 'message', message: 'answer' },
            { type: 'tool-call', name: 'Bash', callId: 'c1', input: { command: 'ls' }, status: 'completed', nativeTitle: 'List files' },
            { type: 'tool-call-result', callId: 'c1', output: 'out', is_error: false },
            { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'context_limit', preTokens: 0 } },
        ])
    })

    it('emits tool-call without result while running', () => {
        const m = convertRecordToWire(rec({
            info: { messageId: 'a2', role: 'assistant' },
            parts: [{ type: 'tool', callId: 'c2', tool: 'Read', state: { input: { path: '/x' }, status: 'running' } }],
        }))
        expect(m?.messages).toEqual([
            { type: 'tool-call', name: 'Read', callId: 'c2', input: { path: '/x' }, status: 'running' },
        ])
    })

    it('filters injections and empty messages', () => {
        expect(isUserVisibleRecord(rec({ info: { messageId: 'x', role: 'user', synthetic: true, visibility: 'model-only' } }))).toBe(false)
        expect(isUserVisibleRecord(rec({ info: { messageId: 'x', role: 'user', semantics: { uiVisibility: 'hidden' } } }))).toBe(false)
        expect(isUserVisibleRecord(rec({ info: { messageId: 'x', role: 'user' } }))).toBe(true)
        expect(convertRecordToWire(rec({ info: { messageId: 'e', role: 'assistant' }, parts: [{ type: 'step-start' }] }))).toBeNull()
        expect(convertRecordsToWire([
            rec({ info: { messageId: 'u1', role: 'user' }, parts: [{ type: 'text', text: 'hi' }] }),
            rec({ info: { messageId: 'e', role: 'assistant' }, parts: [{ type: 'step-start' }] }),
        ])).toHaveLength(1)
    })
})