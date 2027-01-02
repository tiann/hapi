import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyLiveText, completeLiveText, getLiveText, getPanelOpen, rememberPanelOpen, resetLiveText, subscribeLiveText, wasShownLive } from './live-text-store'

const text = () => getLiveText('s').map((view) => [...view.blocks, view.open].join(''))

describe('live text store', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { resetLiveText('s'); vi.runAllTimers(); vi.useRealTimers() })

    it('appends deltas, accepts a full copy, and drops a stream with a gap', () => {
        const listener = vi.fn()
        const unsubscribe = subscribeLiveText('s', listener)
        applyLiveText('s', { streamId: 'a', kind: 'text', offset: 0, text: 'Hel' })
        applyLiveText('s', { streamId: 'a', kind: 'text', offset: 3, text: 'lo' })
        vi.runOnlyPendingTimers()
        expect(text()).toEqual(['Hello'])
        expect(listener).toHaveBeenCalledTimes(1)
        applyLiveText('s', { streamId: 'a', kind: 'text', offset: 0, text: 'Hello again' })
        vi.runOnlyPendingTimers()
        expect(text()).toEqual(['Hello again'])
        applyLiveText('s', { streamId: 'a', kind: 'text', offset: 50, text: 'x' })
        vi.runOnlyPendingTimers()
        expect(text()).toEqual([])
        unsubscribe()
    })

    it('removes the old view when the message arrives in the replay after a reconnect', () => {
        applyLiveText('s', { streamId: 'a', kind: 'text', offset: 0, text: 'Hello' })
        vi.runOnlyPendingTimers()
        rememberPanelOpen('a', true)
        resetLiveText('s')
        expect(text()).toEqual(['Hello'])
        completeLiveText('s', { id: 'm0', content: { role: 'agent', content: { type: 'codex', data: { type: 'message', id: 'a', message: 'Hello' } } } })
        expect(text()).toEqual([])
        expect(getPanelOpen('m0')).toBe(true)
    })

    it('keeps completed text until its message is shown, with a time limit', () => {
        applyLiveText('s', { streamId: 'a', kind: 'text', offset: 0, text: 'Hello' })
        completeLiveText('s', { id: 'm1', content: { role: 'agent', content: { type: 'codex', data: { type: 'message', id: 'a', message: 'Hello' } } } })
        // A partial copy was stored first and is still on screen when the settled one arrives.
        completeLiveText('s', { id: 'm2', content: { role: 'agent', content: { type: 'codex', data: { type: 'message', id: 'a', message: 'Hello!' } } } })
        expect(getLiveText('s')[0]?.completedBy).toEqual(['m1', 'm2'])
        applyLiveText('s', { streamId: 'a', kind: 'text', offset: 0, text: 'Rewritten' })
        vi.advanceTimersByTime(200)
        expect(getLiveText('s')[0]?.completedBy).toEqual(['m1', 'm2'])
        expect(wasShownLive('m1')).toBe(true)
        vi.advanceTimersByTime(3_000)
        expect(text()).toEqual([])
    })
})
