import { describe, expect, it, jest } from 'bun:test'
import type { SyncEvent } from '../sync/syncEngine'
import { VisibilityTracker } from '../visibility/visibilityTracker'
import { LiveTextRelay } from './liveTextRelay'
import { SSEManager } from './sseManager'

function setup() {
    const tracker = new VisibilityTracker()
    const sse = new SSEManager(0, tracker)
    const watch: Array<[string, boolean]> = []
    const relay = new LiveTextRelay(sse, (sessionId, active) => { watch.push([sessionId, active]) })
    const connect = (id: string, options: { sessionId?: string; all?: boolean; visible?: boolean; send?: () => void | Promise<void> } = {}) => {
        const events: SyncEvent[] = []
        const ids: Array<string | undefined> = []
        sse.subscribe({
            id, namespace: 'default', all: options.all ?? !options.sessionId, sessionId: options.sessionId ?? null,
            visibility: options.visible === false ? 'hidden' : 'visible',
            send: (event, eventId) => { events.push(event); ids.push(eventId); return options.send?.() },
            sendHeartbeat: () => {}
        })
        sse.startLive(id)
        const texts = () => events.flatMap((event) => event.type === 'message-delta' ? [[event.offset, event.text]] : [])
        return { events, ids, texts }
    }
    const delta = (offset: number, text: string) => relay.handleDelta('s', { streamId: 'a', kind: 'text', offset, text }, 'cli')
    return { tracker, sse, relay, watch, connect, delta }
}

describe('LiveTextRelay', () => {
    it('streams only to visible viewers of the session and catches up late ones', () => {
        const { tracker, sse, relay, watch, connect, delta } = setup()
        delta(0, 'nobody is watching')
        const global = connect('global')
        const both = connect('both', { sessionId: 's', all: true })
        const hidden = connect('hidden', { sessionId: 's', visible: false })
        expect(watch).toEqual([])
        const first = connect('first', { sessionId: 's' })
        expect(watch).toEqual([['s', true]])
        delta(0, 'Hel')
        delta(3, 'lo')
        const second = connect('second', { sessionId: 's' })
        expect(first.texts()).toEqual([[0, 'Hel'], [3, 'lo']])
        expect(second.texts()).toEqual([[0, 'Hello']])
        expect(first.ids).toEqual([undefined, undefined])
        expect([global.events, both.events, hidden.events]).toEqual([[], [], []])
        tracker.setVisibility('hidden', 'default', 'visible')
        sse.refreshLive('hidden')
        expect(hidden.texts()).toEqual([[0, 'Hello']])
        relay.handleCompleted('s', ['a'])
        expect(connect('third', { sessionId: 's' }).events).toEqual([])
        relay.stop()
    })

    it('ends the old streams, on hidden pages too, when another connection takes over', () => {
        const { tracker, sse, relay, connect, delta } = setup()
        const viewer = connect('viewer', { sessionId: 's' })
        const other = connect('other', { sessionId: 's' })
        delta(0, 'Hello')
        tracker.setVisibility('viewer', 'default', 'hidden')
        sse.refreshLive('viewer')
        relay.handleDelta('s', { streamId: 'b', kind: 'text', offset: 0, text: 'New' }, 'restarted cli')
        expect(viewer.events.at(-1)?.type).toBe('message-delta-end')
        expect(other.events.slice(-2).map(({ type }) => type)).toEqual(['message-delta-end', 'message-delta'])
        relay.stop()
    })

    it('keeps open text for viewers that return after a long time', () => {
        jest.useFakeTimers()
        try {
            const { tracker, sse, relay, watch, connect, delta } = setup()
            const viewer = connect('viewer', { sessionId: 's' })
            delta(0, 'Hello')
            tracker.setVisibility('viewer', 'default', 'hidden')
            sse.refreshLive('viewer')
            jest.advanceTimersByTime(10_000)
            expect(watch.at(-1)).toEqual(['s', false])
            tracker.setVisibility('viewer', 'default', 'visible')
            sse.refreshLive('viewer')
            // The CLI starts over, but the viewer gets only what it lacks.
            delta(0, 'Hello again')
            expect(viewer.events.map(({ type }) => type)).toEqual(['message-delta', 'message-delta'])
            expect(viewer.texts()).toEqual([[0, 'Hello'], [5, ' again']])
            relay.stop()
        } finally { jest.useRealTimers() }
    })

    it('keeps the only copy after a crash, until the session is removed or ends normally', () => {
        const { relay, connect, delta } = setup()
        const viewer = connect('viewer', { sessionId: 's' })
        delta(0, 'Hello')
        relay.handleSessionEvent({ type: 'session-ended', sessionId: 's', reason: 'error' })
        expect(viewer.events.map(({ type }) => type)).toEqual(['message-delta'])
        expect(connect('returning', { sessionId: 's' }).texts()).toEqual([[0, 'Hello']])
        relay.handleSessionEvent({ type: 'session-removed', sessionId: 's' })
        expect(viewer.events.at(-1)?.type).toBe('message-delta-end')
        delta(0, 'Again')
        relay.handleSessionEvent({ type: 'session-ended', sessionId: 's', reason: 'terminated' })
        expect(connect('late', { sessionId: 's' }).events).toEqual([])
        relay.stop()
    })

    it('ends text from a crash when the next CLI connects, even if that CLI sends no text', () => {
        const { relay, connect, delta } = setup()
        const viewer = connect('viewer', { sessionId: 's' })
        delta(0, 'Hello')
        relay.handleSessionEvent({ type: 'session-ended', sessionId: 's', reason: 'error' })
        relay.handleCliConnected('s')
        expect(viewer.events.map(({ type }) => type)).toEqual(['message-delta', 'message-delta-end'])
        // The crash is settled: this CLI may now lose its connection and return.
        relay.handleDelta('s', { streamId: 'b', kind: 'text', offset: 0, text: 'New' }, 'next cli')
        relay.handleCliConnected('s')
        expect(viewer.events.at(-1)?.type).toBe('message-delta')
        relay.stop()
    })

    it('keeps the text through an ordinary reconnect, also after an error without open text', () => {
        const { relay, connect, delta } = setup()
        const viewer = connect('viewer', { sessionId: 's' })
        relay.handleSessionEvent({ type: 'session-ended', sessionId: 's', reason: 'error' })
        delta(0, 'Hello')
        relay.handleCliConnected('s')
        expect(viewer.events.map(({ type }) => type)).toEqual(['message-delta'])
        expect(connect('late', { sessionId: 's' }).texts()).toEqual([[0, 'Hello']])
        relay.stop()
    })

    it('never queues much for a slow viewer, and continues where it stopped', async () => {
        const { tracker, sse, relay, connect, delta } = setup()
        const writes: Array<() => void> = []
        const viewer = connect('slow', { sessionId: 's', send: () => new Promise<void>((resolve) => { writes.push(resolve) }) })
        const text = `x${'😀'.repeat(80_000)}`
        delta(0, text)
        delta(text.length, 'end')
        for (const visibility of ['hidden', 'visible'] as const) {
            tracker.setVisibility('slow', 'default', visibility)
            sse.refreshLive('slow')
        }
        let most = 0
        // Without waiting for another delta: the agent may have paused.
        while (writes.length > 0) {
            most = Math.max(most, writes.length)
            writes.shift()!()
            await new Promise((resolve) => setTimeout(resolve, 0))
        }
        expect(most).toBeLessThan(5)
        expect(viewer.texts().map(([, part]) => part).join('')).toBe(`${text}end`)
        expect(viewer.texts().filter(([, part]) => /[\ud800-\udbff]$/.test(String(part)))).toEqual([])
        relay.stop()
    })
})
