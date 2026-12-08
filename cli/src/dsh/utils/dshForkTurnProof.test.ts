import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { projectDshNativeForkTurns, proveDshCompletedTurn, type DshNativeForkTurn } from './dshForkTurnProof'

const early: DshNativeForkTurn = { inputDigest: 'a'.repeat(64), outputDigest: 'b'.repeat(64), toolCallIds: ['edit-1', 'read-2'], endSeq: 19 }
const later: DshNativeForkTurn = { inputDigest: 'c'.repeat(64), outputDigest: 'd'.repeat(64), toolCallIds: [], endSeq: 30 }

describe('DSH completed-turn proof', () => {
    it('chooses the earlier inclusive native turn end, not the latest', () => {
        expect(proveDshCompletedTurn([early, later], [early, later], 1)).toBe(19)
        expect(proveDshCompletedTurn([early, later], [early, later], 2)).toBe(30)
    })

    it('requires the independently projected complete histories, even when the requested prefix matches', () => {
        expect(() => proveDshCompletedTurn([early], [early, later], 1)).toThrow('different complete turn counts')
        expect(() => proveDshCompletedTurn([early, { ...later, outputDigest: 'f'.repeat(64) }], [early, later], 1)).toThrow('could not be verified')
    })

    it('rejects a changed tool order and invalid digest', () => {
        expect(() => proveDshCompletedTurn([{ ...early, toolCallIds: ['read-2', 'edit-1'] }], [early], 1)).toThrow('could not be verified')
        const invalid = { ...early, inputDigest: 'synthetic' }
        expect(() => proveDshCompletedTurn([invalid], [invalid], 1)).toThrow('could not be verified')
    })

    it('rejects non-increasing native positions and out-of-range cuts', () => {
        expect(() => proveDshCompletedTurn([early, later], [early, { ...later, endSeq: early.endSeq }], 1)).toThrow('could not be verified')
        for (const invalid of [0, 3, Infinity, 1.5]) {
            expect(() => proveDshCompletedTurn([early, later], [early, later], invalid)).toThrow('No completed DSH turn')
        }
    })
})

const nativeRow = (type: string, data: Record<string, unknown>) => ({ type, data })
const input = (number: number, value: string) => ({
    role: 'user', id: `user-${number}`, source: { kind: 'user' }, content: [{ type: 'text', text: value }]
})
const assistant = (turn: number, step: number, content: unknown[], finish = 'stop') => nativeRow('assistant/message', {
    turn, step, message: { id: `agent-${turn}-${step}`, role: 'assistant', source: { kind: 'model' }, content },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: finish } } }]
})
const text = (value: string) => ({ type: 'text', text: value })
const turnStart = (turn: number, prompt: ReturnType<typeof input>) => [
    nativeRow('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [prompt] }),
    nativeRow('turn/start', { turn }),
    nativeRow('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
    nativeRow('step/start', { turn, step: 1 }),
    nativeRow('user/message', prompt)
]
const turnEnd = (turn: number, step: number) => [
    nativeRow('step/end', { turn, step }),
    nativeRow('turn/end', { turn, reason: { kind: 'completed' } })
]
const call = (id: string) => ({ id, name: 'fixture_tool', arguments: '{}' })
const toolCall = ({ id, ...args }: ReturnType<typeof call>) => nativeRow('tool/call', { turn: 1, step: 1, callId: id, ...args })
const toolResult = (id: string) => nativeRow('tool/result', { turn: 1, step: 1, message: {
    id: `result-${id}`, role: 'tool', source: { kind: 'tool', callId: id }, toolCallId: id, content: [text('fixture result')]
} })
const index = (events: ReturnType<typeof nativeRow>[]) => events.map((event, seq) => ({ seq, ...event }))
const digest = (domain: string, value: unknown) => createHash('sha256').update(JSON.stringify([`dsh-fork-${domain}-v1`, value])).digest('hex')

function fixture() {
    return [
        nativeRow('permission/preset', { preset: 'fixture' }),
        ...turnStart(1, input(1, '  first\r\n🐇  ')),
        nativeRow('user/message', { id: 'context-1', role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [text('fixture runtime only')] }),
        nativeRow('request/header', { reason: 'initial' }),
        assistant(1, 1, [text(' A'), { type: 'reasoning', text: 'reasoning' }, text('B '),
            { type: 'tool-call', ...call('call-z') }, { type: 'tool-call', ...call('call-a') }], 'tool-calls'),
        toolCall(call('call-z')), toolCall(call('call-a')), toolResult('call-a'), toolResult('call-z'),
        nativeRow('step/end', { turn: 1, step: 1 }),
        nativeRow('step/start', { turn: 1, step: 2 }),
        assistant(1, 2, [text('done')]), ...turnEnd(1, 2),
        ...turnStart(2, input(2, 'second')),
        assistant(2, 1, [text('tail')]), ...turnEnd(2, 1)
    ]
}

describe('durable native DSH fork projection', () => {
    it('uses the actual completed sequence and matches ACP text spans and tool call order', () => {
        const events = index(fixture())
        const native = projectDshNativeForkTurns(events)
        const shown = [
            { inputDigest: digest('input', '  first\r\n🐇  '), outputDigest: digest('output', [' AB ', '', 'done']), toolCallIds: ['call-z', 'call-a'] },
            { inputDigest: digest('input', 'second'), outputDigest: digest('output', ['tail']), toolCallIds: [] }
        ]
        expect(native).toEqual(shown.map((turn, i) => ({ ...turn, endSeq: events.filter(event => event.type === 'turn/end')[i]!.seq })))
        expect(proveDshCompletedTurn(shown, native, 1)).toBe(native[0]!.endSeq)
        expect(() => proveDshCompletedTurn([{ ...shown[0]!, inputDigest: digest('input', 'first\n🐇') }, shown[1]!], native, 1)).toThrow()
        expect(() => proveDshCompletedTurn([shown[0]!, { ...shown[1]!, outputDigest: digest('output', ['ta']) }], native, 1)).toThrow()
    })

    it('accepts inherited markers at distinct completed boundaries, not duplicate or mid-turn markers', () => {
        const seed = nativeRow('session/end-seed', { inherited: true })
        const events = fixture().flatMap(event => event.type === 'turn/end' ? [event, seed] : [event])
        expect(projectDshNativeForkTurns(index(events))).toHaveLength(2)
        expect(() => projectDshNativeForkTurns(index([...events, seed]))).toThrow()
        const inside = fixture().findIndex(event => event.type === 'step/end')
        expect(() => projectDshNativeForkTurns(index([...events.slice(0, inside), seed, ...events.slice(inside)]))).toThrow()
    })

    it('rejects leading and interior gaps and unfinished native tail', () => {
        const events = index(fixture())
        expect(() => projectDshNativeForkTurns(events.slice(1))).toThrow()
        expect(() => projectDshNativeForkTurns(events.filter((_, i) => i !== 2))).toThrow()
        expect(() => projectDshNativeForkTurns(events.slice(0, -1))).toThrow()
        expect(() => projectDshNativeForkTurns(index([...fixture(), turnStart(3, input(3, 'queued'))[0]!]))).toThrow()
    })

    it('ignores the Desktop launcher model selection and delivery receipt around the head', () => {
        const events = index([
            nativeRow('model/selection', { model: 'deepseek-flash', provider: 'deepseek-official', reasoningEffort: 'default' }),
            ...fixture(),
            nativeRow('session-log-deepseek/delivery-accepted', { sessionId: 'native', sessionFormatVersion: 4, throughSeq: 1 })
        ])
        const native = projectDshNativeForkTurns(events)
        expect(native).toHaveLength(2)
        expect(native[0]!.endSeq).toBe(events.filter(event => event.type === 'turn/end')[0]!.seq)
        expect(proveDshCompletedTurn([
            { inputDigest: digest('input', '  first\r\n🐇  '), outputDigest: digest('output', [' AB ', '', 'done']), toolCallIds: ['call-z', 'call-a'] },
            { inputDigest: digest('input', 'second'), outputDigest: digest('output', ['tail']), toolCallIds: [] }
        ], native, 1)).toBe(native[0]!.endSeq)
    })

    it('ignores Desktop agent-instructions and skill-catalog overlays after the operator prompt', () => {
        const overlay = (kind: string, id: string) => nativeRow('user/message', {
            id, role: 'user', source: { kind, form: 'overlay', baseline: 'fixture', baselineIdentity: 'id', changes: [] },
            content: [text(`launcher ${kind}`)]
        })
        const head = fixture().slice(0, 6)
        const tail = fixture().slice(6)
        const events = index([
            ...head,
            overlay('agent-instructions', 'agent-instructions'),
            overlay('skill-catalog', 'skill-catalog'),
            ...tail
        ])
        const native = projectDshNativeForkTurns(events)
        expect(native).toHaveLength(2)
        expect(native[0]!.inputDigest).toBe(digest('input', '  first\r\n🐇  '))
        expect(() => projectDshNativeForkTurns(index([
            nativeRow('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [input(2, 'second operator')] }),
            nativeRow('turn/start', { turn: 1 }),
            nativeRow('step/start', { turn: 1, step: 1 }),
            overlay('agent-instructions', 'agent-instructions'),
            overlay('agent-instructions', 'agent-instructions-2'),
            nativeRow('user/message', input(2, 'second operator'))
        ]))).toThrow()
        expect(() => projectDshNativeForkTurns(index([
            nativeRow('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [input(2, 'second operator')] }),
            nativeRow('turn/start', { turn: 1 }),
            nativeRow('step/start', { turn: 1, step: 1 }),
            overlay('skill-catalog', 'skill-catalog'),
            nativeRow('user/message', input(2, 'second operator'))
        ]))).toThrow()
    })

    it('rejects native batch/injections, attachments, retries and truncation', () => {
        const replace = (type: string, changed: ReturnType<typeof nativeRow>) => {
            const events = fixture()
            events[events.findIndex(event => event.type === type)] = changed
            expect(() => projectDshNativeForkTurns(index(events))).toThrow('verifiable turn shape')
        }
        const enqueue = (inserted: unknown[]) => nativeRow('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted })
        replace('agent/inbox/spliced', enqueue([input(1, 'first'), input(3, 'batch')]))
        replace('agent/inbox/spliced', enqueue([{ ...input(1, 'first'), content: [text('first'), { type: 'image' }] }]))
        replace('user/message', nativeRow('user/message', input(1, 'different than enqueued')))
        replace('request/header', nativeRow('request/header', { reason: 'retry' }))
        replace('turn/end', nativeRow('turn/end', { turn: 1, reason: { kind: 'max-tokens' } }))
        replace('assistant/message', assistant(1, 1, [text('truncated')], 'length'))
        replace('tool/result', nativeRow('compaction/prune', { shadowedSeqs: [1] }))
        replace('tool/call', toolCall(call('different-id')))
        expect(() => projectDshNativeForkTurns(index(fixture().filter(event => event !== undefined && event.type !== 'tool/result')))).toThrow()
    })
})
