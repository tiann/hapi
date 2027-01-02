import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyLiveTextDelta, LIVE_TEXT_MAX_CHARS, type LiveTextDelta } from '@hapi/protocol/liveText'
import { LiveTextPublisher } from './liveText'

describe('LiveTextPublisher', () => {
    beforeEach(() => { vi.useFakeTimers() })
    afterEach(() => { vi.useRealTimers() })

    function setup() {
        const sent: LiveTextDelta[] = []
        const state = { ready: true }
        const end = vi.fn()
        const live = new LiveTextPublisher({ ready: () => state.ready, delta: (delta) => sent.push(delta), end })
        const received = () => sent.reduce<string | undefined>((text, delta) => applyLiveTextDelta(text, delta) ?? 'gap', undefined)
        return { sent, state, end, live, received }
    }

    it('sends nothing until someone watches, then a full copy and merged deltas', () => {
        const { sent, live, received } = setup()
        live.append('a', 'text', 'One ')
        vi.advanceTimersByTime(1_000)
        expect(sent).toEqual([])
        live.setWatched(true)
        for (const word of ['two ', 'three ', 'four']) live.append('a', 'text', word)
        vi.advanceTimersByTime(100)
        expect(sent.map((delta) => [delta.offset, delta.text])).toEqual([[0, 'One '], [4, 'two three four']])
        live.setWatched(false)
        live.append('a', 'text', '!')
        live.setWatched(true)
        expect(received()).toBe('One two three four!')
    })

    it('sends only what an updated full text adds, and starts over when it was rewritten', () => {
        const { sent, end, live, received } = setup()
        live.setWatched(true)
        for (const text of ['world', 'world!', 'hello world!', 'hello']) {
            live.update('a', 'text', text)
            vi.advanceTimersByTime(100)
        }
        expect(sent.map((delta) => [delta.offset, delta.text])).toEqual([[0, 'world'], [5, '!'], [0, 'hello world!'], [0, 'hello']])
        // Without an end the hub would keep the longer text.
        expect(end).toHaveBeenCalledTimes(2)
        expect(received()).toBe('hello')
    })

    it('merges while the socket is backed up and never splits a surrogate pair', () => {
        const { sent, state, live, received } = setup()
        live.setWatched(true)
        state.ready = false
        live.append('a', 'text', 'x\ud83d')
        vi.advanceTimersByTime(500)
        expect(sent).toEqual([])
        state.ready = true
        vi.advanceTimersByTime(100)
        expect(sent.at(-1)?.text).toBe('x')
        live.append('a', 'text', '\ude00')
        vi.advanceTimersByTime(100)
        expect(received()).toBe('x😀')
    })

    it('sends an end once the socket is no longer backed up', () => {
        const { state, end, live } = setup()
        live.setWatched(true)
        live.append('r', 'reasoning', 'hmm')
        vi.advanceTimersByTime(100)
        state.ready = false
        // Even when the socket has to reconnect first.
        live.setWatched(false)
        live.discard('r')
        vi.advanceTimersByTime(300)
        expect(end).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
        state.ready = true
        live.setWatched(false)
        expect(end.mock.calls).toEqual([['r']])
    })

    it('stops an oversized stream but still returns its text when interrupted', () => {
        const { sent, end, live } = setup()
        live.setWatched(true)
        live.append('a', 'text', 'x'.repeat(LIVE_TEXT_MAX_CHARS))
        vi.advanceTimersByTime(100)
        live.append('a', 'text', 'y')
        expect(end.mock.calls).toEqual([['a']])
        live.setWatched(true)
        expect(sent).toHaveLength(1)
        expect(live.interrupt()[0]?.text).toHaveLength(LIVE_TEXT_MAX_CHARS)
    })

    it('returns unfinished answer text and ends unfinished reasoning', () => {
        const { end, live } = setup()
        live.setWatched(true)
        live.append('r', 'reasoning', 'hmm')
        live.append('a', 'text', 'partial')
        live.append('done', 'text', 'done')
        vi.advanceTimersByTime(100)
        live.complete(['done'])
        expect(live.interrupt()).toEqual([{ streamId: 'a', text: 'partial' }])
        expect(end.mock.calls).toEqual([['r']])
    })
})
