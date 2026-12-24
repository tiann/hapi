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
 * moment. For agy, whose runtime never echoes steers, a later
 * `messages-consumed` for that row must stamp that send time as `invoked_at`
 * — a confirmation-time stamp lands the steered bubble below the reply it
 * caused, and placing a row below what clients already read must reset their
 * catch-up cursors.
 */

const SEND_TIME = 5_000_000
const REPLY_TIME = 5_010_000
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
    const activity: Array<{ sessionId: string; updatedAt: number }> = []
    const delivered: Array<{ sessionId: string; deliveredAt: number }> = []
    const socket = new FakeSocket()
    registerSessionHandlers(socket as unknown as CliSocketWithData, {
        store,
        resolveSessionAccess: () => ({ ok: true, value: store.sessions.getSession(session.id)! }),
        emitAccessError() {},
        onWebappEvent: (event) => handlerEvents.push(event),
        onSessionActivity: (sessionId, updatedAt) => activity.push({ sessionId, updatedAt }),
        onPromptDelivered: (sessionId, deliveredAt) => delivered.push({ sessionId, deliveredAt })
    })
    return { store, engine, session, sseEvents, handlerEvents, activity, delivered, socket }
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

async function steerRow(h: Harness, localId: string): Promise<void> {
    const steerRpc = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockResolvedValue({ steered: true })
    try {
        const message = h.store.messages.addMessage(h.session.id, { role: 'user', content: { type: 'text', text: 'correction' } }, localId)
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
    it('stamps an agy steer confirmed later with the send time, not the confirmation time', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, handlerEvents, socket } = h
            try {
                await steerRow(h, 'steer-1')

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

    it('stamps a Claude steer confirmed later with the confirmation time, not the RPC time', async () => {
        await withClock(async (setNow) => {
            const h = createHarness('claude')
            const { store, engine, session, handlerEvents, socket } = h
            try {
                await steerRow(h, 'steer-1')

                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })

                const stamped = consumedEvents(handlerEvents).at(-1)
                expect(stamped).toMatchObject({ sessionId: session.id, localIds: ['steer-1'] })
                expect(stamped!.invokedAt).toBe(CONFIRM_TIME)
                const row = store.messages.getAllMessages(session.id).find((entry) => entry.localId === 'steer-1')
                expect(row?.invokedAt).toBe(CONFIRM_TIME)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('resets catch-up cursors when a confirmed agy steer lands below messages already read', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, socket } = h
            try {
                await steerRow(h, 'steer-1')

                // The agent replies while the steer is still unconfirmed.
                setNow(REPLY_TIME)
                const reply = store.messages.addMessage(session.id, { text: 'reply' })

                // A client reads through the reply, then polls again later.
                const page = engine.getMessagesPage(session.id, { limit: 10, before: null })
                expect(page.page.epoch).toBe(0)
                const cursor = { at: page.page.snapshotHeadAt!, seq: page.page.snapshotHeadSeq! }
                expect(cursor).toEqual({ at: REPLY_TIME, seq: reply.seq })

                // The confirmation places the steer row below that cursor.
                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })
                expect(store.messages.getMessageEpoch(session.id)).toBe(1)

                const catchUp = engine.getMessagesPage(session.id, { limit: 10, after: cursor, epoch: 0 })
                expect(catchUp.page.direction).toBe('latest')
                expect(catchUp.page.reset).toBe(true)
                expect(catchUp.page.epoch).toBe(1)
                expect(catchUp.messages.map((message) => message.id)).toContain(store.messages.getAllMessages(session.id).find((entry) => entry.localId === 'steer-1')!.id)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('resets catch-up cursors when a reply shares the steer send millisecond', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, socket } = h
            try {
                await steerRow(h, 'steer-1')

                // The reply lands in the same millisecond as the send time, so
                // only its higher seq places it after the steer.
                const reply = store.messages.addMessage(session.id, { text: 'reply' })
                expect(reply.createdAt).toBe(SEND_TIME)

                const page = engine.getMessagesPage(session.id, { limit: 10, before: null })
                const cursor = { at: page.page.snapshotHeadAt!, seq: page.page.snapshotHeadSeq! }
                expect(cursor).toEqual({ at: SEND_TIME, seq: reply.seq })

                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })
                expect(store.messages.getMessageEpoch(session.id)).toBe(1)

                const catchUp = engine.getMessagesPage(session.id, { limit: 10, after: cursor, epoch: 0 })
                expect(catchUp.page.reset).toBe(true)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('resets catch-up cursors when a queued row newer than the send time is the head', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, socket } = h
            try {
                await steerRow(h, 'steer-1')

                // A row queued while the steer is unconfirmed sorts above it.
                setNow(REPLY_TIME)
                const queued = store.messages.addMessage(session.id, { text: 'queued' }, 'queued-1')
                expect(queued.invokedAt).toBeNull()
                const page = engine.getMessagesPage(session.id, { limit: 10, before: null })
                expect({ at: page.page.snapshotHeadAt, seq: page.page.snapshotHeadSeq }).toEqual({
                    at: REPLY_TIME,
                    seq: queued.seq
                })

                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })
                expect(store.messages.getMessageEpoch(session.id)).toBe(1)
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('advances session activity and delivery at the confirmation time, not the send time', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, activity, delivered, socket } = h
            try {
                await steerRow(h, 'steer-1')

                setNow(CONFIRM_TIME)
                socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-1'], steered: true })

                const row = store.messages.getAllMessages(session.id).find((entry) => entry.localId === 'steer-1')
                expect(row?.invokedAt).toBe(SEND_TIME)
                expect(store.sessions.getSession(session.id)?.updatedAt).toBe(CONFIRM_TIME)
                expect(activity.at(-1)).toEqual({ sessionId: session.id, updatedAt: CONFIRM_TIME })
                expect(delivered.at(-1)).toEqual({ sessionId: session.id, deliveredAt: CONFIRM_TIME })
            } finally {
                engine.stop()
                store.close()
            }
        })
    })

    it('forgets the send time when the row is requeued', async () => {
        await withClock(async (setNow) => {
            const h = createHarness()
            const { store, engine, session, handlerEvents, socket } = h
            try {
                await steerRow(h, 'steer-1')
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
                await steerRow(h, 'steer-1')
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
