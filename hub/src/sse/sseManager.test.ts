import { describe, expect, it } from 'bun:test'
import { SSEManager } from './sseManager'
import type { SyncEvent } from '../sync/syncEngine'

it('closes a stalled subscriber once pending writes reach the bound', () => {
    const manager = new SSEManager(0, new VisibilityTracker())
    let closed = 0
    manager.subscribe({ id: 'slow', namespace: 'default', all: true,
        send: () => new Promise<void>(() => {}), sendHeartbeat: () => {}, close: () => { closed++ } })
    for (let i = 0; i < 4200; i++) manager.broadcast({ type: 'session-updated', sessionId: 's', namespace: 'default' })
    expect(closed).toBe(1)
    expect(manager.hasSubscription('slow')).toBe(false)
})

it('also bounds stalled subscriber writes by bytes', () => {
    const manager = new SSEManager(0, new VisibilityTracker())
    let closed = 0
    manager.subscribe({ id: 'slow-bytes', namespace: 'default', all: true,
        send: () => new Promise<void>(() => {}), sendHeartbeat: () => {}, close: () => { closed++ } })
    for (let i = 0; i < 10; i++) manager.broadcast({ type: 'session-updated', sessionId: 'x'.repeat(512 * 1024), namespace: 'default' })
    expect(closed).toBe(1)
    expect(manager.hasSubscription('slow-bytes')).toBe(false)
})
import { VisibilityTracker } from '../visibility/visibilityTracker'

describe('SSEManager namespace filtering', () => {
    it('routes events to matching namespace', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const receivedAlpha: SyncEvent[] = []
        const receivedBeta: SyncEvent[] = []

        manager.subscribe({
            id: 'alpha',
            namespace: 'alpha',
            all: true,
            send: (event) => {
                receivedAlpha.push(event)
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'beta',
            namespace: 'beta',
            all: true,
            send: (event) => {
                receivedBeta.push(event)
            },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        expect(receivedAlpha).toHaveLength(1)
        expect(receivedBeta).toHaveLength(0)
    })

    it('broadcasts connection-changed to all namespaces', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: Array<{ id: string; event: SyncEvent }> = []

        manager.subscribe({
            id: 'alpha',
            namespace: 'alpha',
            all: true,
            send: (event) => {
                received.push({ id: 'alpha', event })
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'beta',
            namespace: 'beta',
            all: true,
            send: (event) => {
                received.push({ id: 'beta', event })
            },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'connection-changed', data: { status: 'connected' } })

        expect(received).toHaveLength(2)
        expect(received.map((entry) => entry.id).sort()).toEqual(['alpha', 'beta'])
    })

    it('sends toast only to visible connections in a namespace', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: Array<{ id: string; event: SyncEvent }> = []

        manager.subscribe({
            id: 'visible',
            namespace: 'alpha',
            all: true,
            visibility: 'visible',
            send: (event) => {
                received.push({ id: 'visible', event })
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'hidden',
            namespace: 'alpha',
            all: true,
            visibility: 'hidden',
            send: (event) => {
                received.push({ id: 'hidden', event })
            },
            sendHeartbeat: () => {}
        })

        manager.subscribe({
            id: 'other',
            namespace: 'beta',
            all: true,
            visibility: 'visible',
            send: (event) => {
                received.push({ id: 'other', event })
            },
            sendHeartbeat: () => {}
        })

        const toastEvent: Extract<SyncEvent, { type: 'toast' }> = {
            type: 'toast',
            data: {
                title: 'Test',
                body: 'Toast body',
                sessionId: 'session-1',
                url: '/sessions/session-1'
            }
        }

        const delivered = await manager.sendToast('alpha', toastEvent)

        expect(delivered).toBe(1)
        expect(received).toHaveLength(1)
        expect(received[0]?.id).toBe('visible')
    })
})

describe('SSEManager reconnect replay', () => {
    type Sent = { event: SyncEvent; eventId: string | undefined }

    function subscribeCollecting(
        manager: SSEManager,
        id: string,
        options: { namespace?: string; sessionId?: string | null; all?: boolean; resumeFrom?: string | null } = {}
    ): { sent: Sent[]; resume: 'ok' | 'gap'; replay: Array<{ event: SyncEvent; eventId: string }> } {
        const sent: Sent[] = []
        const result = manager.subscribe({
            id,
            namespace: options.namespace ?? 'alpha',
            all: options.all ?? !options.sessionId,
            sessionId: options.sessionId ?? null,
            resumeFrom: options.resumeFrom ?? null,
            send: (event, eventId) => {
                sent.push({ event, eventId })
            },
            sendHeartbeat: () => {}
        })
        return { sent, resume: result.resume, replay: result.replay }
    }

    it('assigns monotonic ids to broadcast events', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')

        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        expect(sent).toHaveLength(2)
        const [first, second] = sent
        expect(first?.eventId).toMatch(/^[0-9a-f-]{8}:1:[0-9a-f]{8}$/)
        expect(second?.eventId).toMatch(/^[0-9a-f-]{8}:2:[0-9a-f]{8}$/)
        expect(first?.eventId?.split(':')[0]).toBe(second?.eventId?.split(':')[0])
        expect(first?.eventId?.split(':')[2]).toBe(second?.eventId?.split(':')[2])
    })

    it('resumes with a filtered replay of missed events', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')

        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'beta' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { sessionId: 's1', resumeFrom: cursor })

        expect(reconnect.resume).toBe('ok')
        // s2 filtered out (session mismatch), beta filtered out (namespace)
        expect(reconnect.replay).toHaveLength(1)
        expect(reconnect.replay[0]?.event).toMatchObject({ sessionId: 's1', namespace: 'alpha' })
        expect(reconnect.replay[0]?.eventId?.split(':')[1]).toBe('4')
    })

    it('resumes ok with empty replay when nothing was missed', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })

        expect(reconnect.resume).toBe('ok')
        expect(reconnect.replay).toHaveLength(0)

        // no pending queue: live events flow immediately
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        expect(reconnect.sent).toHaveLength(1)
    })

    it('reports a gap for foreign or malformed cursors', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        for (const cursor of ['deadbeef:1', 'not-a-cursor', ':', 'deadbeef:', '']) {
            const { resume, replay } = subscribeCollecting(manager, `c-${cursor}`, { resumeFrom: cursor || null })
            expect(resume).toBe('gap')
            expect(replay).toHaveLength(0)
        }
    })

    it('reports a gap for cursors from the future', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        const [epoch, , tag] = sent[0]?.eventId?.split(':') ?? []
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { resumeFrom: `${epoch}:999:${tag}` })
        expect(reconnect.resume).toBe('gap')
    })

    it('rejects a cursor issued under a different namespace', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a', { namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        manager.unsubscribe('a')

        // Same subscription shape, different authenticated namespace (token
        // swap on the same hub): the alpha cursor must not vouch for beta.
        const foreign = subscribeCollecting(manager, 'b', { namespace: 'beta', resumeFrom: cursor })
        expect(foreign.resume).toBe('gap')
        expect(foreign.replay).toHaveLength(0)

        // The same cursor is still valid for its own namespace.
        const home = subscribeCollecting(manager, 'c', { namespace: 'alpha', resumeFrom: cursor })
        expect(home.resume).toBe('ok')
        expect(home.replay).toHaveLength(1)
    })

    it('reports a gap when the cursor has been evicted from the ring', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        // Overflow the 256-entry ring so the first event is evicted
        for (let i = 0; i < 300; i++) {
            manager.broadcast({ type: 'session-updated', sessionId: `s${i}`, namespace: 'alpha' })
        }
        manager.unsubscribe('a')

        const stale = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })
        expect(stale.resume).toBe('gap')

        const fresh = subscribeCollecting(manager, 'c', { resumeFrom: sent[298]?.eventId })
        expect(fresh.resume).toBe('ok')
        expect(fresh.replay).toHaveLength(1)
        expect(fresh.replay[0]?.event).toMatchObject({ sessionId: 's299' })
    })

    it('queues live broadcasts during replay and drains them in order', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })
        manager.unsubscribe('a')

        const reconnect = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })
        expect(reconnect.replay).toHaveLength(1)

        // Fires while the caller is still writing the replay: must be queued,
        // not delivered.
        manager.broadcast({ type: 'session-updated', sessionId: 's3', namespace: 'alpha' })
        expect(reconnect.sent).toHaveLength(0)

        await manager.drainPending('b')
        expect(reconnect.sent).toHaveLength(1)
        expect(reconnect.sent[0]?.event).toMatchObject({ sessionId: 's3' })
        expect(reconnect.sent[0]?.eventId?.split(':')[1]).toBe('3')

        // After the drain the connection is live
        manager.broadcast({ type: 'session-updated', sessionId: 's4', namespace: 'alpha' })
        expect(reconnect.sent).toHaveLength(2)
    })

    it('drains events that arrive while the drain itself is awaiting', async () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })
        manager.unsubscribe('a')

        const order: string[] = []
        let injected = false
        manager.subscribe({
            id: 'b',
            namespace: 'alpha',
            all: true,
            resumeFrom: sent[0]?.eventId,
            send: async (event) => {
                const sessionId = 'sessionId' in event ? event.sessionId : '?'
                order.push(String(sessionId))
                if (!injected) {
                    injected = true
                    // Simulates a broadcast racing in mid-drain
                    manager.broadcast({ type: 'session-updated', sessionId: 's-mid', namespace: 'alpha' })
                    await Promise.resolve()
                }
            },
            sendHeartbeat: () => {}
        })
        manager.broadcast({ type: 'session-updated', sessionId: 's3', namespace: 'alpha' })

        await manager.drainPending('b')

        expect(order).toEqual(['s3', 's-mid'])
    })

    it('evicts by byte budget while keeping at least one event', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const { sent } = subscribeCollecting(manager, 'a')
        const bigMetadata = 'x'.repeat(1_500_000)
        manager.broadcast({ type: 'session-updated', sessionId: 'big-1', namespace: 'alpha', data: { summary: bigMetadata } as never })
        manager.broadcast({ type: 'session-updated', sessionId: 'big-2', namespace: 'alpha', data: { summary: bigMetadata } as never })
        manager.broadcast({ type: 'session-updated', sessionId: 'big-3', namespace: 'alpha', data: { summary: bigMetadata } as never })
        manager.unsubscribe('a')

        // Only big-3 fits the 2MB budget, so big-2 was evicted UNSEEN by a
        // cursor pointing at big-1 - that cursor cannot resume...
        const stale = subscribeCollecting(manager, 'b', { resumeFrom: sent[0]?.eventId })
        expect(stale.resume).toBe('gap')

        // ...while a cursor at big-2 only needs big-3, which survives. An
        // evicted event the client has already seen never blocks resume.
        const fresh = subscribeCollecting(manager, 'c', { resumeFrom: sent[1]?.eventId })
        expect(fresh.resume).toBe('ok')
        expect(fresh.replay).toHaveLength(1)
        expect(fresh.replay[0]?.event).toMatchObject({ sessionId: 'big-3' })
    })
})

describe('SSEManager agy catalog announcements', () => {
    it('reaches the global connection the app always keeps open, and no other namespace', () => {
        // The app runs one `all` connection plus a session-scoped one
        // (web/src/lib/appSseSubscriptions.ts), so this is what decides whether
        // an open in-session picker hears about a new catalog.
        const manager = new SSEManager(0, new VisibilityTracker())
        const globalAlpha: SyncEvent[] = []
        const sessionAlpha: SyncEvent[] = []
        const machineAlpha: SyncEvent[] = []
        const globalBeta: SyncEvent[] = []

        manager.subscribe({
            id: 'alpha-global', namespace: 'alpha', all: true,
            send: (event) => { globalAlpha.push(event) }, sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'alpha-session', namespace: 'alpha', all: false, sessionId: 's1',
            send: (event) => { sessionAlpha.push(event) }, sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'alpha-machine', namespace: 'alpha', all: false, machineId: 'm1',
            send: (event) => { machineAlpha.push(event) }, sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'beta-global', namespace: 'beta', all: true,
            send: (event) => { globalBeta.push(event) }, sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'machine-agy-models-updated', machineId: 'm1', namespace: 'alpha' })

        expect(globalAlpha).toHaveLength(1)
        expect(machineAlpha).toHaveLength(1)
        // A session-scoped connection carries no machineId, so it is not the
        // route: the global connection is.
        expect(sessionAlpha).toHaveLength(0)
        expect(globalBeta).toHaveLength(0)
    })

    it('serializes each broadcast once and shares the encoded payload across live and replayed subscribers', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const payloadsA: Array<string | undefined> = []
        const payloadsB: Array<string | undefined> = []

        const sub1 = manager.subscribe({
            id: 'a',
            namespace: 'alpha',
            all: true,
            send: (_event, _eventId, serialized) => { payloadsA.push(serialized) },
            sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'b',
            namespace: 'alpha',
            all: true,
            send: (_event, _eventId, serialized) => { payloadsB.push(serialized) },
            sendHeartbeat: () => {}
        })
        expect(sub1.resume).toBe('gap')

        const stringifyCallsBefore = JSON.stringify
        let calls = 0
        JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
            calls += 1
            return stringifyCallsBefore(...args)
        }) as typeof JSON.stringify
        try {
            const seenCursorIds: string[] = []
            manager.subscribe({
                id: 'c',
                namespace: 'alpha',
                all: true,
                send: (_event, id) => { if (id) seenCursorIds.push(id) },
                sendHeartbeat: () => {}
            })
            const event1: SyncEvent = { type: 'session-updated', sessionId: 's-1', namespace: 'alpha' }
            const event2: SyncEvent = { type: 'session-updated', sessionId: 's-2', namespace: 'alpha' }
            manager.broadcast(event1)
            manager.broadcast(event2)

            expect(calls).toBe(2)
            expect(payloadsA).toEqual([stringifyCallsBefore(event1), stringifyCallsBefore(event2)])
            expect(payloadsB).toEqual([stringifyCallsBefore(event1), stringifyCallsBefore(event2)])

            const reconnect = manager.subscribe({
                id: 'd',
                namespace: 'alpha',
                all: true,
                resumeFrom: seenCursorIds[0],
                send: () => {},
                sendHeartbeat: () => {}
            })
            expect(calls).toBe(2)
            expect(reconnect.resume).toBe('ok')
            expect(reconnect.replay.map((entry) => entry.serialized)).toEqual([stringifyCallsBefore(event2)])
        } finally {
            JSON.stringify = stringifyCallsBefore
        }
    })
})

describe('SSEManager hold while hidden', () => {
    // A heartbeat every 5 ms, and a connection is ended at the first heartbeat after its page has
    // been hidden for 300 ms. Timers only ever fire late, so a look at 100 ms is before that unless
    // it is 200 ms late, and one at 900 ms after it unless the heartbeats are 600 ms late.
    function build() {
        const tracker = new VisibilityTracker()
        const manager = new SSEManager(5, tracker, { holdCloseMs: 300 })
        /** Mirrors the route: the tracker first, then the manager. */
        const report = (id: string, state: 'visible' | 'hidden') => {
            tracker.setVisibility(id, 'alpha', state)
            manager.noteVisibility(id, state)
        }
        return { tracker, manager, report }
    }

    function subscribe(manager: SSEManager, id: string, options: { visibility?: 'visible' | 'hidden'; hold?: boolean } = {}) {
        const seen = { sent: [] as string[], heartbeats: 0, closed: 0 }
        manager.subscribe({
            id,
            namespace: 'alpha',
            all: true,
            visibility: options.visibility ?? 'visible',
            hold: options.hold,
            send: (event) => { seen.sent.push('sessionId' in event ? `${event.type}:${event.sessionId}` : event.type) },
            sendHeartbeat: () => { seen.heartbeats += 1 },
            close: () => { seen.closed += 1 }
        })
        return seen
    }

    const update = (sessionId: string): SyncEvent => ({ type: 'session-updated', sessionId, namespace: 'alpha' }) as SyncEvent
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

    it('ends a connection that asked to be held once its page has been hidden for a while', async () => {
        const { tracker, manager, report } = build()
        const phone = subscribe(manager, 'phone', { hold: true })
        const sibling = subscribe(manager, 'sibling', { hold: true })

        report('phone', 'hidden')
        await wait(100)
        // Hidden, but not for long enough yet.
        expect(manager.hasSubscription('phone')).toBe(true)

        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(false)
        expect(phone.closed).toBe(1)
        expect(tracker.isVisibleConnection('phone')).toBe(false)
        // Another page that is visible is left alone, and keeps its heartbeat.
        expect(manager.hasSubscription('sibling')).toBe(true)
        expect(sibling.closed).toBe(0)
        expect(sibling.heartbeats).toBeGreaterThan(0)
        manager.stop()
    })

    it('keeps a connection whose page came back before that, and counts afresh the next time it is hidden', async () => {
        const { manager, report } = build()
        const phone = subscribe(manager, 'phone', { hold: true })

        report('phone', 'hidden')
        await wait(100)
        report('phone', 'visible')
        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(true)
        expect(phone.closed).toBe(0)

        // Hidden again: had the count gone on from the first time, it would be over by now.
        report('phone', 'hidden')
        await wait(100)
        expect(manager.hasSubscription('phone')).toBe(true)
        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(false)
        expect(phone.closed).toBe(1)
        manager.stop()
    })

    it('ends a connection that asked to be held and connected while its page was hidden', async () => {
        const { manager, report } = build()
        const tab = subscribe(manager, 'tab', { hold: true, visibility: 'hidden' })
        const shown = subscribe(manager, 'shown', { hold: true, visibility: 'hidden' })

        await wait(100)
        report('shown', 'visible')
        await wait(800)
        expect(manager.hasSubscription('tab')).toBe(false)
        expect(tab.closed).toBe(1)
        expect(manager.hasSubscription('shown')).toBe(true)
        expect(shown.closed).toBe(0)
        manager.stop()
    })

    it('is written to exactly as before, until it is ended', async () => {
        const { manager, report } = build()
        const phone = subscribe(manager, 'phone', { hold: true })

        report('phone', 'hidden')
        manager.broadcast(update('s2'))
        await wait(100)
        // While it is still open, a hidden page gets what it always got: events, and a heartbeat.
        expect(phone.sent).toEqual(['session-updated:s2'])
        expect(phone.heartbeats).toBeGreaterThan(0)

        await wait(800)
        expect(manager.hasSubscription('phone')).toBe(false)
        manager.broadcast(update('s3'))
        expect(phone.sent).toEqual(['session-updated:s2'])
        manager.stop()
    })

    it('never touches a connection that did not ask to be held', async () => {
        const { manager, report } = build()
        const plain = subscribe(manager, 'plain', { visibility: 'hidden' })
        const other = subscribe(manager, 'other')

        report('plain', 'hidden')
        report('other', 'hidden')
        report('other', 'visible')
        await wait(1000)
        // Hidden as long as the ones above, and still there with its heartbeat.
        expect(manager.hasSubscription('plain')).toBe(true)
        expect(manager.hasSubscription('other')).toBe(true)
        expect(plain.closed).toBe(0)
        expect(plain.heartbeats).toBeGreaterThan(0)
        manager.stop()
    })
})
