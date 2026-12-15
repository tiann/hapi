import { describe, expect, it, spyOn } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol/types'
import { RpcGateway } from './rpcGateway'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'
import type { CliSocketWithData } from '../socket/socketTypes'
import { registerSessionHandlers } from '../socket/handlers/cli/sessionHandlers'

/**
 * Hub-side steer placement: the moment `steerQueuedMessage` answers
 * `{ steered: true }` is the earliest hub-observable "the request was written"
 * moment. A later `messages-consumed` for that row must stamp that send time as
 * `invoked_at`, not the confirmation time — agy >= 1.5.9 never echoes steers,
 * so the confirmation only arrives at turn end and a confirmation-time stamp
 * lands the steered bubble below the reply it caused.
 */

const SEND_TIME = 5_000_000
const CONFIRM_TIME = 5_030_000

class FakeSocket {
    private readonly handlers = new Map<string, (data: unknown, ack?: (response: unknown) => void) => void>()

    on(event: string, handler: (data: unknown, ack?: (response: unknown) => void) => void): this {
        this.handlers.set(event, handler)
        return this
    }

    trigger(event: string, data: unknown, ack?: (response: unknown) => void): void {
        this.handlers.get(event)?.(data, ack)
    }
}

function createHarness(flavor: 'agy' | 'claude' = 'agy') {
    const store = new Store(':memory:')
    const sseEvents: SyncEvent[] = []
    const io = { of: () => ({ to: () => ({ emit() {} }) }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast(event: SyncEvent) { sseEvents.push(event) } } as never)
    const metadata = flavor === 'agy'
        ? { path: '/tmp/project', host: 'localhost', flavor, agyProtocol: 'acp' }
        : { path: '/tmp/project', host: 'localhost', flavor }
    const session = engine.getOrCreateSession(
        `steer-placement-${flavor}`,
        metadata,
        { requests: {}, completedRequests: {} },
        'default'
    )
    const handlerEvents: SyncEvent[] = []
    const socket = new FakeSocket()
    registerSessionHandlers(socket as unknown as CliSocketWithData, {
        store,
        resolveSessionAccess: () => ({ ok: true, value: store.sessions.getSession(session.id)! }),
        emitAccessError() {},
        onWebappEvent: (event) => handlerEvents.push(event)
    })
    return { store, engine, session, sseEvents, handlerEvents, socket }
}

type Harness = ReturnType<typeof createHarness>

/** Pins the hub clock so the send moment and the confirmation moment differ. */
async function withClock(run: (setNow: (at: number) => void) => Promise<void>): Promise<void> {
    let now = SEND_TIME
    const clock = spyOn(Date, 'now').mockImplementation(() => now)
    try {
        await run((at) => { now = at })
    } finally {
        clock.mockRestore()
    }
}

function consumedEvents(events: SyncEvent[]): Array<{ sessionId: string; localIds: string[]; invokedAt: number }> {
    return events.filter((event): event is Extract<SyncEvent, { type: 'messages-consumed' }> => event.type === 'messages-consumed')
}

async function steerAgyRow(h: Harness, localId: string): Promise<void> {
    const steerRpc = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockResolvedValue({ steered: true })
    try {
        const message = h.store.messages.addMessage(h.session.id, { text: 'correction' }, localId)
        // The CLI persists `dispatching` before the RPC returns (setSteerDeliveryState).
        h.store.messages.setMessagesDeliveryState(h.session.id, [localId], 'dispatching')
        expect(await h.engine.steerQueuedMessage(h.session.id, message.id)).toEqual({
            status: 'steered', localId
        })
    } finally {
        steerRpc.mockRestore()
    }
}

describe('hub steer placement', () => {
    it('stamps a steered row confirmed later with the send time, not the confirmation time', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, handlerEvents, socket } = h
            try {
                await steerAgyRow(h, 'steer-1')

                // The confirmation arrives a full turn later.
                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })

                const stamped = consumedEvents(handlerEvents).at(-1)
                expect(stamped).toMatchObject({ sessionId: session.id, localIds: ['steer-1'] })
                expect(stamped!.invokedAt).toBe(SEND_TIME)
                const row = store.messages.getAllMessages(session.id).find((entry) => entry.localId === 'steer-1')
                expect(row?.invokedAt).toBe(SEND_TIME)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('publishes the accepted dispatching signal for agy only, at the steered return', async () => {
        await withClock(async () => {
            for (const flavor of ['agy', 'claude'] as const) {
                const h = createHarness(flavor)
                const { store, engine, session, sseEvents } = h
                try {
                    await steerAgyRow(h, 'steer-1')
                    const indeterminate = sseEvents.filter((event) => event.type === 'messages-indeterminate')
                    if (flavor === 'agy') {
                        expect(indeterminate).toEqual([
                            expect.objectContaining({
                                sessionId: session.id,
                                localIds: ['steer-1'],
                                dispatching: true,
                                accepted: true
                            })
                        ])
                    } else {
                        expect(indeterminate).toEqual([])
                    }
                } finally {
                    engine.stop()
                    store.close()
                }
            }
        })
    })

    it('forgets the send time when the row is requeued', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, handlerEvents, socket } = h
            try {
                await steerAgyRow(h, 'steer-1')
                socket.trigger('messages-steer-state', { sid: session.id, localIds: ['steer-1'], state: 'queued' })

                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })
                expect(consumedEvents(handlerEvents).at(-1)!.invokedAt).toBe(CONFIRM_TIME)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('forgets the send time when the row is marked indeterminate', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, handlerEvents, socket } = h
            try {
                await steerAgyRow(h, 'steer-1')
                socket.trigger('messages-indeterminate', { sid: session.id, localIds: ['steer-1'] })

                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })
                expect(consumedEvents(handlerEvents).at(-1)!.invokedAt).toBe(CONFIRM_TIME)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('leaves a non-steered consume at the confirmation time', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, handlerEvents, socket } = h
            try {
                store.messages.addMessage(session.id, { text: 'plain drain' }, 'plain-1')
                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['plain-1'] })
                expect(consumedEvents(handlerEvents).at(-1)!.invokedAt).toBe(CONFIRM_TIME)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })
})
