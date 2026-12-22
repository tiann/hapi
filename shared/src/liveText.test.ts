import { describe, expect, it } from 'bun:test'
import { applyLiveTextDelta, getCompletedLiveStreamIds } from './liveText'

describe('live text', () => {
    it('appends deltas, skips known text and reports gaps', () => {
        expect(applyLiveTextDelta(undefined, { offset: 0, text: 'Hel' })).toBe('Hel')
        expect(applyLiveTextDelta('Hel', { offset: 2, text: 'llo' })).toBe('Hello')
        expect(applyLiveTextDelta('Hello', { offset: 1, text: 'el' })).toBe('Hello')
        expect(applyLiveTextDelta('Hel', { offset: 4, text: 'o' })).toBeNull()
        expect(applyLiveTextDelta(undefined, { offset: 1, text: 'x' })).toBeNull()
    })

    it('finds the streams that a stored message replaces', () => {
        const agent = (type: string, data: unknown) => ({ role: 'agent', content: { type, data } })
        expect(getCompletedLiveStreamIds(agent('output', { liveStreamIds: ['a', 1, 'b'] }))).toEqual(['a', 'b'])
        expect(getCompletedLiveStreamIds(agent('codex', { type: 'reasoning', id: 'r' }))).toEqual(['r'])
        expect(getCompletedLiveStreamIds(agent('codex', { type: 'tool-call', id: 't' }))).toEqual([])
    })
})
