import { describe, expect, it, vi } from 'vitest'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { QueueItem } from '@/utils/MessageQueue2'
import { openQueuedSteer, type SteerDeliveryClient } from './steerDelivery'

type Mode = { permissionMode: string }

const mode: Mode = { permissionMode: 'default' }
const modeHasher = (value: Mode) => JSON.stringify(value)

type Harness = {
    queue: MessageQueue2<Mode>
    client: SteerDeliveryClient & { calls: { dispatching: string[][]; queued: string[][]; indeterminate: string[][]; consumed: Array<[string[], { steered?: boolean } | undefined]> } }
}

type StagedState = { dispatch: boolean; queued: boolean }
type Staged = SteerDeliveryClient & { calls: Harness['client']['calls']; setDispatch(value: boolean): void; setQueued(value: boolean): void }

function harness(options: Partial<StagedState> = {}): Harness {
    const queue = new MessageQueue2<Mode>(modeHasher)
    const staged: StagedState = { dispatch: true, queued: true, ...options }
    const calls = { dispatching: [] as string[][], queued: [] as string[][], indeterminate: [] as string[][], consumed: [] as Array<[string[], { steered?: boolean } | undefined]> }
    const client: Staged = {
        setSteerDeliveryState: vi.fn(async (localIds: string[], state: 'queued' | 'dispatching') => (
            state === 'dispatching' ? staged.dispatch : staged.queued
        )),
        emitSteerIndeterminate: vi.fn((localIds: string[]) => { calls.indeterminate.push(localIds) }),
        emitMessagesConsumed: vi.fn((localIds: string[], options?: { steered?: boolean }) => { calls.consumed.push([localIds, options]) }),
        calls,
        setDispatch: (value: boolean) => { staged.dispatch = value },
        setQueued: (value: boolean) => { staged.queued = value }
    }
    return { queue, client: client as Harness['client'] }
}

function open(queue: MessageQueue2<Mode>, client: SteerDeliveryClient, localId = 'local-1') {
    queue.push('steer me', mode, localId)
    const result = openQueuedSteer(queue, client, localId, (item: QueueItem<Mode>) => item.mode === mode)
    if ('error' in result) throw new Error(`reserve unexpectedly failed: ${result.error}`)
    return result.steer
}

async function armed(queue: MessageQueue2<Mode>, client: SteerDeliveryClient) {
    const steer = open(queue, client)
    expect(await steer.beginDispatch()).toBe('dispatching')
    return steer
}

/** Defers the hub's answer to the next state change. */
function deferNext(client: SteerDeliveryClient) {
    const original = client.setSteerDeliveryState as ReturnType<typeof vi.fn>
    let release!: (value: boolean) => void
    const ack = new Promise<boolean>((resolve) => { release = resolve })
    original.mockImplementationOnce(async () => await ack)
    return release
}

describe('openQueuedSteer reservation', () => {
    it('refuses rows that are absent, control commands, or mounted under a different mode', () => {
        const queue = new MessageQueue2<Mode>(modeHasher)
        const client = harness().client
        expect(openQueuedSteer(queue, client, 'missing', () => true)).toMatchObject({ error: 'Message not in queue' })
        queue.push('/compact', mode, 'command')
        expect(openQueuedSteer(queue, client, 'command', () => true, (message) => message.trimStart().startsWith('/')))
            .toMatchObject({ error: 'Control commands cannot be steered' })
        queue.push('other', { permissionMode: 'plan' }, 'other-mode')
        expect(openQueuedSteer(queue, client, 'other-mode', (item) => item.mode === mode))
            .toMatchObject({ error: 'Queued message mode differs from the active turn' })
        expect(queue.pendingLocalIds()).toEqual(['command', 'other-mode'])
    })
})

describe('QueuedSteer dispatch stamp', () => {
    it('persists dispatching before returning an unaffected reservation', async () => {
        const h = harness()
        const steer = open(h.queue, h.client)
        await expect(steer.beginDispatch()).resolves.toBe('dispatching')
        expect(h.client.setSteerDeliveryState).toHaveBeenCalledWith(['local-1'], 'dispatching')
    })

    it('holds the row rather than sending when the durable stamp is rejected', async () => {
        const h = harness({ dispatch: false })
        const steer = open(h.queue, h.client)
        await expect(steer.beginDispatch()).resolves.toBe('indeterminate')
        expect(h.queue.peekByLocalId('local-1')).toBeNull()
        expect(steer.reservation.state).toBe('indeterminate')
        expect(h.client.emitSteerIndeterminate).toHaveBeenCalledWith(['local-1'])
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled()
    })

    it('returns an already-reset row to queued instead of holding it', async () => {
        const h = harness({ dispatch: false })
        const steer = open(h.queue, h.client)
        h.queue.reset()
        await expect(steer.beginDispatch()).resolves.toBe('dropped')
        expect(h.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        expect(h.client.setSteerDeliveryState).toHaveBeenLastCalledWith(['local-1'], 'queued')
        expect(steer.reservation.state).toBe('cancelled')
        expect(steer.reservation.cancelReason).toBe('queue-reset')
    })

    it('undoes a stamp whose ack landed after a local reset', async () => {
        const h = harness()
        const steer = open(h.queue, h.client)
        const release = deferNext(h.client)
        const stamping = steer.beginDispatch()
        h.queue.reset()
        release(true)
        await expect(stamping).resolves.toBe('dropped')
        expect(h.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        expect(h.client.setSteerDeliveryState).toHaveBeenLastCalledWith(['local-1'], 'queued')
    })

    it('keeps dispatching when the explicit cancel cannot retract a live reservation', async () => {
        const h = harness()
        const steer = open(h.queue, h.client)
        const release = deferNext(h.client)
        const stamping = steer.beginDispatch()
        expect(h.queue.cancelByLocalId('local-1')).toBe('in-flight')
        release(true)
        await expect(stamping).resolves.toBe('dispatching')
        expect(steer.reservation.state).toBe('dispatching')
        expect(h.client.emitSteerIndeterminate).not.toHaveBeenCalled()
    })
})

describe('QueuedSteer restore', () => {
    it('puts the row back at its original position with the hub stamped queued', async () => {
        const h = harness()
        const steer = await armed(h.queue, h.client)
        h.queue.push('next', mode, 'next-local')
        await steer.restoreToQueue()
        expect(h.client.setSteerDeliveryState).toHaveBeenLastCalledWith(['local-1'], 'queued')
        expect(h.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        expect(h.queue.queue.map((item) => item.localId)).toEqual(['local-1', 'next-local'])
    })

    it('holds the row when the queued restore is not acknowledged', async () => {
        const h = harness({ queued: false })
        const steer = await armed(h.queue, h.client)
        await steer.restoreToQueue()
        expect(steer.reservation.state).toBe('indeterminate')
        expect(h.client.emitSteerIndeterminate).toHaveBeenCalledWith(['local-1'])
    })

    it('drops the row when a handoff resets the queue after the queued ack', async () => {
        const h = harness()
        const steer = await armed(h.queue, h.client)
        const release = deferNext(h.client)
        const restoring = steer.restoreToQueue()
        await vi.waitFor(() => expect(h.client.setSteerDeliveryState).toHaveBeenLastCalledWith(['local-1'], 'queued'))
        h.queue.reset()
        release(true)
        await restoring
        expect(h.queue.pendingLocalIds()).toEqual([])
        expect(h.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        expect(h.client.setSteerDeliveryState).toHaveBeenLastCalledWith(['local-1'], 'queued')
    })

    it('keeps an already-origin-indeterminate row out of automatic replay', async () => {
        const h = harness()
        const steer = await armed(h.queue, h.client)
        steer.reservation.originIndeterminate = true
        await steer.restoreToQueue()
        expect(h.client.setSteerDeliveryState).not.toHaveBeenCalledWith(['local-1'], 'queued')
        // The queue stores that row only as a held reservation, not replayable.
        expect(h.queue.pendingLocalIds()).toEqual([])
        expect(h.client.emitSteerIndeterminate).not.toHaveBeenCalled()
    })

    it('tells the hub to hold an already-origin-indeterminate row that a reset dropped', async () => {
        const h = harness()
        const steer = await armed(h.queue, h.client)
        steer.reservation.originIndeterminate = true
        h.queue.reset()
        await steer.restoreToQueue()
        expect(h.client.setSteerDeliveryState).not.toHaveBeenCalledWith(['local-1'], 'queued')
        expect(h.client.emitSteerIndeterminate).toHaveBeenCalledExactlyOnceWith(['local-1'])
        expect(h.queue.pendingLocalIds()).toEqual([])
    })
})

describe('QueuedSteer settlement', () => {
    it('consumes once, in before-commit, commit, after-commit order, and never emits twice', async () => {
        const h = harness()
        const steer = await armed(h.queue, h.client)
        const order: string[] = []
        await expect(steer.commitDelivered(async () => {
            order.push('before-commit')
            await Promise.resolve()
        }, () => {
            order.push('after-commit')
        })).resolves.toBe(true)
        expect(order).toEqual(['before-commit', 'after-commit'])
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1'], { steered: true })
        expect(h.queue.cancelByLocalId('local-1')).toBe('consumed')
        await expect(steer.commitDelivered()).resolves.toBe(false)
        expect(h.client.emitMessagesConsumed).toHaveBeenCalledTimes(1)
    })

    it('holds an ambiguous outcome once and never replays it', async () => {
        const h = harness()
        const steer = await armed(h.queue, h.client)
        steer.holdIndeterminate()
        expect(steer.reservation.state).toBe('indeterminate')
        expect(h.client.emitSteerIndeterminate).toHaveBeenCalledWith(['local-1'])
        expect(h.queue.peekByLocalId('local-1')).toBeNull()
        steer.holdIndeterminate()
        expect(h.client.emitSteerIndeterminate).toHaveBeenCalledTimes(1)
    })

    it('never consumes a reservation whose ticket was already held', async () => {
        const h = harness()
        const steer = await armed(h.queue, h.client)
        steer.holdIndeterminate()
        await expect(steer.commitDelivered()).resolves.toBe(false)
        expect(h.client.emitMessagesConsumed).not.toHaveBeenCalled()
    })
})
