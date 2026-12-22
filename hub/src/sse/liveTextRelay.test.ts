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
    const connect = (id: string, options: { sessionId?: string; visible?: boolean; send?: () => void | Promise<void> } = {}) => {
        const events: SyncEvent[] = []
        const ids: Array<string | undefined> = []
        sse.subscribe({
            id, namespace: 'default', all: !options.sessionId, sessionId: options.sessionId ?? null,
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
        expect([global.events, hidden.events]).toEqual([[], []])
        tracker.setVisibility('hidden', 'default', 'visible')
        sse.refreshLive('hidden')
        expect(hidden.texts()).toEqual([[0, 'Hello']])
        relay.handleCompleted('s', ['a'])
        expect(connect('third', { sessionId: 's' }).events).toEqual([])
        relay.stop()
    })

    it('ends a stream on hidden pages too, and only its own producer can lose it', () => {
        jest.useFakeTimers()
        try {
            const { tracker, sse, relay, connect, delta } = setup()
            const viewer = connect('viewer', { sessionId: 's' })
            const other = connect('other', { sessionId: 's' })
            delta(0, 'Hello')
            relay.handleProducerGone('denied socket')
            jest.advanceTimersByTime(20_000)
            delta(5, ' again')
            expect(viewer.texts().at(-1)).toEqual([5, ' again'])
            tracker.setVisibility('viewer', 'default', 'hidden')
            sse.refreshLive('viewer')
            relay.handleProducerGone('cli')
            jest.advanceTimersByTime(20_000)
            expect([viewer, other].map(({ events }) => events.at(-1)?.type)).toEqual(['message-delta-end', 'message-delta-end'])
            relay.stop()
        } finally { jest.useRealTimers() }
    })

    it('skips frames for a backed-up viewer and then sends the full text', async () => {
        const { tracker, sse, relay, connect, delta } = setup()
        let release = () => {}
        let blocked = true
        const viewer = connect('slow', {
            sessionId: 's',
            send: () => blocked ? new Promise<void>((resolve) => { release = resolve }) : undefined
        })
        const big = 'x'.repeat(40_000)
        delta(0, big)
        delta(big.length, 'skipped ')
        for (const visibility of ['hidden', 'visible'] as const) {
            tracker.setVisibility('slow', 'default', visibility)
            sse.refreshLive('slow')
        }
        expect(viewer.texts()).toHaveLength(1)
        blocked = false
        release()
        await new Promise((resolve) => setTimeout(resolve, 0))
        // Without waiting for another delta: the agent may have paused.
        expect(viewer.texts().at(-1)).toEqual([0, `${big}skipped `])
        delta(big.length + 8, 'end')
        expect(viewer.texts().at(-1)).toEqual([big.length + 8, 'end'])
        relay.stop()
    })
})
