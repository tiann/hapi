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

describe('SSEManager summaryOnly and inline image preview stripping', () => {
    it('skips regular message-received events for all+summaryOnly connections during live broadcast and replay while preserving scheduled messages and metadata events', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const summaryEvents: SyncEvent[] = []
        const fullAllEvents: SyncEvent[] = []
        const sessionEvents: SyncEvent[] = []
        const cursorIds: string[] = []

        manager.subscribe({
            id: 'global-summary',
            namespace: 'default',
            all: true,
            summaryOnly: true,
            visibility: 'visible',
            send: (event, eventId) => {
                summaryEvents.push(event)
                if (eventId) cursorIds.push(eventId)
            },
            sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'global-legacy',
            namespace: 'default',
            all: true,
            visibility: 'visible',
            send: (event) => { fullAllEvents.push(event) },
            sendHeartbeat: () => {}
        })
        manager.subscribe({
            id: 'session-s1',
            namespace: 'default',
            all: false,
            sessionId: 's1',
            visibility: 'visible',
            send: (event) => { sessionEvents.push(event) },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'session-updated', sessionId: 'anchor', namespace: 'default' })
        const anchorCursor = cursorIds[0]
        expect(anchorCursor).toBeTruthy()

        manager.broadcast({
            type: 'message-received',
            sessionId: 's1',
            namespace: 'default',
            message: { id: 'm1', seq: 1, localId: null, content: { role: 'agent', content: { type: 'text', text: 'hello' } }, createdAt: 1 }
        })
        manager.broadcast({
            type: 'message-received',
            sessionId: 's2',
            namespace: 'default',
            message: { id: 'm2', seq: 1, localId: null, scheduledAt: 999999, content: { role: 'user', content: { type: 'text', text: 'later' } }, createdAt: 2 }
        })
        manager.broadcast({
            type: 'session-updated',
            sessionId: 's1',
            namespace: 'default'
        })
        manager.broadcast({
            type: 'scheduled-matured',
            sessionId: 's2',
            namespace: 'default',
            messageId: 'm2'
        } as SyncEvent)

        expect(summaryEvents.map((e) => e.type)).toEqual(['session-updated', 'message-received', 'session-updated', 'scheduled-matured'])
        expect(summaryEvents[1]?.type === 'message-received' ? summaryEvents[1].message.id : null).toBe('m2')
        expect(fullAllEvents.map((e) => e.type)).toEqual(['session-updated', 'message-received', 'message-received', 'session-updated', 'scheduled-matured'])
        expect(sessionEvents.map((e) => e.type)).toEqual(['message-received', 'session-updated'])

        // Replaying with summaryOnly=true also filters out regular message-received events.
        const resumed = manager.subscribe({
            id: 'global-summary-resumed',
            namespace: 'default',
            all: true,
            summaryOnly: true,
            resumeFrom: anchorCursor,
            send: () => {},
            sendHeartbeat: () => {}
        })
        expect(resumed.resume).toBe('ok')
        expect(resumed.replay.map((entry) => entry.event.type)).toEqual([
            'message-received',
            'session-updated',
            'scheduled-matured'
        ])
        expect(resumed.replay[0]?.event.type === 'message-received' ? resumed.replay[0].event.message.id : null).toBe('m2')
        manager.stop()
    })

    it('strips large inline image previews from all broadcast message-received events without mutating input', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const received: Array<{ event: SyncEvent; serialized?: string }> = []
        manager.subscribe({
            id: 's1',
            namespace: 'default',
            sessionId: 's1',
            visibility: 'visible',
            send: (event, _eventId, serialized) => {
                received.push({ event, serialized })
            },
            sendHeartbeat: () => {}
        })

        const bigPreview = `data:image/png;base64,${'A'.repeat(30 * 1024)}`
        const smallPreview = 'data:image/png;base64,tiny'
        const originalMessage = {
            id: 'm-img',
            seq: 1,
            localId: null,
            createdAt: 100,
            content: {
                role: 'user',
                content: {
                    type: 'text',
                    text: 'see image',
                    attachments: [
                        { id: 'att-big', name: 'big.png', previewUrl: bigPreview },
                        { id: 'att-small', name: 'small.png', previewUrl: smallPreview }
                    ]
                }
            }
        }

        manager.broadcast({
            type: 'message-received',
            sessionId: 's1',
            namespace: 'default',
            message: originalMessage
        })

        expect(received).toHaveLength(1)
        const delivered = received[0]!
        expect(delivered.event.type).toBe('message-received')
        const deliveredAttachments = ((delivered.event as Extract<SyncEvent, { type: 'message-received' }>).message.content as {
            content: { attachments: Array<Record<string, unknown>> }
        }).content.attachments
        expect(deliveredAttachments[0]).toEqual({ id: 'att-big', name: 'big.png', hasPreview: true })
        expect(deliveredAttachments[1]).toEqual({ id: 'att-small', name: 'small.png', previewUrl: smallPreview })
        expect(delivered.serialized).not.toContain(bigPreview)
        // Original input object is never mutated.
        expect(originalMessage.content.content.attachments[0]?.previewUrl).toBe(bigPreview)
        manager.stop()
    })
})

describe('SSEManager reliability hardening (heartbeat close, in-place ring folding, drain write timeout)', () => {
    function liveSnapshot(sessionId: string, streamId: string, text: string, n: number): SyncEvent {
        return {
            type: 'message-received',
            sessionId,
            namespace: 'alpha',
            message: {
                id: `snap-${streamId}-${n}`,
                seq: n,
                localId: null,
                content: {
                    role: 'agent',
                    content: {
                        type: 'codex',
                        data: { type: 'message', message: text, id: streamId, streamSnapshot: true, live: true }
                    }
                },
                createdAt: 1_700_000_000_000 + n
            }
        } as unknown as SyncEvent
    }

    it('closes underlying connection stream when heartbeat rejects or throws', async () => {
        const manager = new SSEManager(10, new VisibilityTracker())
        let asyncClosed = 0
        let syncClosed = 0

        manager.subscribe({
            id: 'hb-async-fail',
            namespace: 'alpha',
            all: true,
            send: () => {},
            sendHeartbeat: () => Promise.reject(new Error('socket closed')),
            close: () => { asyncClosed += 1 }
        })
        manager.subscribe({
            id: 'hb-sync-fail',
            namespace: 'alpha',
            all: true,
            send: () => {},
            sendHeartbeat: () => { throw new Error('broken pipe') },
            close: () => { syncClosed += 1 }
        })

        await new Promise((resolve) => setTimeout(resolve, 60))

        expect(manager.hasSubscription('hb-async-fail')).toBe(false)
        expect(manager.hasSubscription('hb-sync-fail')).toBe(false)
        expect(asyncClosed).toBe(1)
        expect(syncClosed).toBe(1)
        manager.stop()
    })

    it('folds same-stream live snapshots in-place in the replay ring so long streams do not overflow the ring budget or trigger false gaps', () => {
        const manager = new SSEManager(0, new VisibilityTracker())
        const sent: Array<{ event: SyncEvent; eventId?: string }> = []
        manager.subscribe({
            id: 'initial',
            namespace: 'alpha',
            all: true,
            visibility: 'visible',
            send: (event, eventId) => { sent.push({ event, eventId }) },
            sendHeartbeat: () => {}
        })

        manager.broadcast({ type: 'session-updated', sessionId: 'anchor', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        expect(cursor).toBeTruthy()

        // Broadcast 100 snapshots of ~30 KiB each (~3.0 MiB raw > 2 MiB ring budget)
        // on the same live stream, interleaved with another session's lifecycle event.
        manager.broadcast({ type: 'session-updated', sessionId: 'other-session', namespace: 'alpha' })
        for (let i = 1; i <= 100; i += 1) {
            manager.broadcast(liveSnapshot('s1', 'stream-long', 'x'.repeat(30_000) + `-${i}`, i))
        }
        manager.unsubscribe('initial')

        const reconnect = manager.subscribe({
            id: 'resumed',
            namespace: 'alpha',
            all: true,
            visibility: 'visible',
            resumeFrom: cursor,
            send: () => {},
            sendHeartbeat: () => {}
        })

        expect(reconnect.resume).toBe('ok')
        expect(reconnect.replay).toHaveLength(2)
        expect(reconnect.replay[0]?.event).toMatchObject({ type: 'session-updated', sessionId: 'other-session' })
        expect(reconnect.replay[1]?.event.type).toBe('message-received')
        expect(
            reconnect.replay[1]?.event.type === 'message-received'
                ? reconnect.replay[1].event.message.id
                : null
        ).toBe('snap-stream-long-100')
    })

    it('aborts drainPending and closes the subscriber when a single write exceeds drainWriteTimeoutMs', async () => {
        const manager = new SSEManager(0, new VisibilityTracker(), { drainWriteTimeoutMs: 40 })
        const sent: Array<{ eventId?: string }> = []
        manager.subscribe({
            id: 'seed',
            namespace: 'alpha',
            all: true,
            send: (_event, eventId) => { sent.push({ eventId }) },
            sendHeartbeat: () => {}
        })
        manager.broadcast({ type: 'session-updated', sessionId: 's0', namespace: 'alpha' })
        const cursor = sent[0]?.eventId
        manager.unsubscribe('seed')
        manager.broadcast({ type: 'session-updated', sessionId: 's1', namespace: 'alpha' })

        let closed = 0
        const resumed = manager.subscribe({
            id: 'hung-drain',
            namespace: 'alpha',
            all: true,
            resumeFrom: cursor,
            send: () => new Promise<void>(() => {}), // never resolves (half-open dead stream)
            sendHeartbeat: () => {},
            close: () => { closed += 1 }
        })
        expect(resumed.replay).toHaveLength(1)

        // Queue a live event while pending is active, then drain.
        manager.broadcast({ type: 'session-updated', sessionId: 's2', namespace: 'alpha' })

        const startedAt = Date.now()
        await manager.drainPending('hung-drain')
        const elapsedMs = Date.now() - startedAt

        expect(elapsedMs).toBeLessThan(1_000)
        expect(manager.hasSubscription('hung-drain')).toBe(false)
        expect(closed).toBe(1)
    })
})
