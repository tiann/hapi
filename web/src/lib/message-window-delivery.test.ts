import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage, MessagesResponse } from '@/types/api'
import { activateMessageWindow, applyAgyDeliveryEvent, clearMessageWindow, getMessageWindowState, getQueuedReconcileCandidateLocalIds, ingestIncomingMessages, invalidateMessageWindow, markMessagesConsumed, markMessagesDispatching, markMessagesIndeterminate, markMessagesProvisional, markMessagesRequeued, syncTailMessages } from './message-window-store'

const sessionId = 'delivery-state-transitions'
const message = () => getMessageWindowState(sessionId).messages[0]!
function seed() {
    ingestIncomingMessages(sessionId, [{ id: 'server-id', localId: 'local-id', seq: 1, createdAt: 1000, invokedAt: null, status: 'queued', content: { role: 'user', content: { type: 'text', text: 'correction' } } } as DecryptedMessage])
}
afterEach(() => clearMessageWindow(sessionId))

const cursor = (seq: number, epoch = 'epoch') => `${epoch}:${seq}:namespace`
const localId = 'local-id'
const attempt = (value = 'a') => ({ sessionId, localIds: [localId], deliveryAttempts: { [localId]: value } })
const pending = (value = 'a'): Partial<DecryptedMessage> =>
    ({ deliveryState: 'indeterminate', deliveryPending: true, deliveryAttempt: value })

function latest(rows: DecryptedMessage[], seq: number, epoch = 'epoch'): MessagesResponse {
    const page: MessagesResponse['page'] = {
        direction: 'latest', epoch: 1, reset: false, limit: 20, hasMore: false,
        nextBeforeSeq: null, nextBeforeAt: null, nextAfterSeq: null, nextAfterAt: null,
        snapshotHeadSeq: null, snapshotHeadAt: null, queueWatermark: cursor(seq, epoch)
    }
    return { messages: rows, page }
}

function deferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    const promise = new Promise<T>(resolvePromise => { resolve = resolvePromise })
    return { promise, resolve }
}

async function refresh(rows: DecryptedMessage[], seq: number) {
    activateMessageWindow(sessionId)
    const response = latest(rows, seq)
    await syncTailMessages({ getMessages: async () => response } as unknown as ApiClient, sessionId)
}

describe('delivery confirmation state', () => {
    it('retains the same durable identity through pending, unknown, and explicit requeue', () => {
        seed()
        markMessagesDispatching(sessionId, ['local-id'])
        expect(message()).toMatchObject({ id: 'server-id', localId: 'local-id', invokedAt: null, deliveryPending: true })
        markMessagesIndeterminate(sessionId, ['local-id'])
        expect(message().deliveryPending).toBeUndefined()
        expect(message().deliveryState).toBe('indeterminate')
        markMessagesRequeued(sessionId, ['local-id'])
        expect(message().deliveryState).toBeUndefined()
        expect(getMessageWindowState(sessionId).messages).toHaveLength(1)
    })

    it('clears pending on consumption and ignores late nonterminal events', () => {
        seed()
        markMessagesDispatching(sessionId, ['local-id'])
        markMessagesConsumed(sessionId, ['local-id'], 2000)
        markMessagesDispatching(sessionId, ['local-id'])
        markMessagesIndeterminate(sessionId, ['local-id'])
        expect(message()).toMatchObject({ id: 'server-id', invokedAt: 2000, status: 'sent' })
        expect(message().deliveryPending).toBeUndefined()
        expect(message().deliveryState).toBeUndefined()
        expect(getMessageWindowState(sessionId).messages).toHaveLength(1)
    })

    it('keeps the provisional placement when reconnect reaffirms dispatching', () => {
        seed()
        markMessagesDispatching(sessionId, ['local-id'])
        markMessagesProvisional(sessionId, ['local-id'], 1500)
        expect(message().placedAt).toBe(1500)

        markMessagesDispatching(sessionId, ['local-id'])
        expect(message().placedAt).toBe(1500)
        expect(message().deliveryPending).toBe(true)

        markMessagesConsumed(sessionId, ['local-id'], 2000)
        expect(message().placedAt).toBeUndefined()
    })

    it('clears the provisional placement when the delivery becomes uncertain or requeued', () => {
        seed()
        markMessagesDispatching(sessionId, ['local-id'])
        markMessagesProvisional(sessionId, ['local-id'], 1500)
        markMessagesIndeterminate(sessionId, ['local-id'])
        expect(message().placedAt).toBeUndefined()

        markMessagesDispatching(sessionId, ['local-id'])
        expect(message().placedAt).toBeUndefined()

        markMessagesProvisional(sessionId, ['local-id'], 1800)
        markMessagesRequeued(sessionId, ['local-id'])
        expect(message().placedAt).toBeUndefined()
    })
})


it('treats an optimistic sent status as unconfirmed until invokedAt is recorded', () => {
    ingestIncomingMessages(sessionId, [{ id: 'server-id', localId: 'local-id', seq: 1, createdAt: 1000, invokedAt: null, status: 'sent', content: { role: 'user', content: { type: 'text', text: 'correction' } } } as DecryptedMessage])
    markMessagesDispatching(sessionId, ['local-id'])
    expect(message()).toMatchObject({ invokedAt: null, deliveryPending: true })
})


it('retains an optimistic sent row in reconnect candidates until invocation is confirmed', () => {
    ingestIncomingMessages(sessionId, [{ id: 'local-id', localId: 'local-id', seq: null, createdAt: 1000, invokedAt: null, status: 'sent', content: { role: 'user', content: { type: 'text', text: 'correction' } } } as DecryptedMessage])
    expect(getQueuedReconcileCandidateLocalIds(sessionId)).toEqual(['local-id'])
})

describe('provisional delivery guards', () => {
    it('ignores a delayed provisional event after the message was requeued by stop', () => {
        seed()
        markMessagesDispatching(sessionId, ['local-id'])
        markMessagesRequeued(sessionId, ['local-id'])
        markMessagesProvisional(sessionId, ['local-id'], 1500)
        expect(message().placedAt).toBeUndefined()
        expect(message().deliveryState).toBeUndefined()
    })
})

describe('provisional delivery persistence', () => {
    it('drops provisional placement on reload and returns to waiting state', () => {
        const sid = 'delivery-reload'
        clearMessageWindow(sid)
        const key = 'hapi:message-window:v2:delivery-reload'
        sessionStorage.setItem(key, JSON.stringify({
            messages: [{
                id: 'server-id', localId: 'local-id', seq: 1, createdAt: 1000, invokedAt: null,
                status: 'queued', deliveryState: 'indeterminate', deliveryPending: true,
                placedAt: 1500,
                content: { role: 'user', content: { type: 'text', text: 'correction' } }
            }],
            hasMore: false,
            oldestPositionAt: 1000,
            oldestPositionSeq: 1,
            newestPositionAt: 1000,
            newestPositionSeq: 1,
            contextNewestAt: 1000,
            contextNewestSeq: 1,
            epoch: 1,
            requiresLatestReset: false
        }))
        const state = getMessageWindowState(sid)
        expect(state.messages[0]?.placedAt).toBeUndefined()
        expect(state.messages[0]?.deliveryPending).toBe(true)
        expect(state.requiresLatestReset).toBe(true)
        clearMessageWindow(sid)
    })
})

describe('authoritative agy delivery projection', () => {
    it.each([true, false])('converges across stream arrival orders (placement first: %s)', placementFirst => {
        const dispatch = () => applyAgyDeliveryEvent({ type: 'messages-indeterminate', dispatching: true, ...attempt() }, cursor(11))
        const place = () => applyAgyDeliveryEvent({ type: 'messages-provisional', placedAt: 1500, ...attempt() }, cursor(12))
        if (placementFirst) { place(); dispatch() } else { dispatch(); place() }
        seed()
        expect(message()).toMatchObject({ placedAt: 1500, deliveryPending: true, deliveryAttempt: 'a' })

        applyAgyDeliveryEvent({ type: 'messages-indeterminate', dispatching: true, placementRevoked: true, ...attempt() }, cursor(13))
        place()
        expect(message().placedAt).toBeUndefined()
        expect(message().deliveryPending).toBe(true)

        applyAgyDeliveryEvent({ type: 'messages-indeterminate', ...attempt() }, cursor(14))
        dispatch()
        expect(message().deliveryPending).toBeUndefined()
        expect(message().deliveryState).toBe('indeterminate')

        applyAgyDeliveryEvent({ type: 'messages-indeterminate', dispatching: true, ...attempt('b') }, cursor(16))
        place()
        expect(message()).toMatchObject({ deliveryPending: true, deliveryAttempt: 'b' })
        expect(message().placedAt).toBeUndefined()
    })

    it.each(['waiting', 'placed', 'expired', 'unknown', 'requeued', 'confirmed', 'absent'])(
        'applies the latest %s queue snapshot and ignores older events', async state => {
            seed()
            const original = message()
            await refresh([{ ...original, ...pending() }], 10)
            applyAgyDeliveryEvent({ type: 'messages-provisional', placedAt: 1500, ...attempt() }, cursor(11))
            expect(message().placedAt).toBe(1500)
            const rows = state === 'absent' ? [] : [{
                ...original,
                ...(state === 'placed' ? { ...pending(), deliveryPlacementActive: true as const } : {}),
                ...(state === 'expired' ? pending() : {}),
                ...(state === 'waiting' ? pending('b') : {}),
                ...(state === 'unknown' ? { deliveryState: 'indeterminate' as const, deliveryAttempt: 'a' } : {}),
                ...(state === 'requeued' ? { deliveryAttempt: 'a' } : {}),
                ...(state === 'confirmed' ? { invokedAt: 1500 } : {})
            }]
            await refresh(rows, 12)
            applyAgyDeliveryEvent({ type: 'messages-provisional', placedAt: 1500, ...attempt() }, cursor(11))
            if (state === 'absent') {
                ingestIncomingMessages(sessionId, [original], cursor(9))
                expect(getMessageWindowState(sessionId).messages).toHaveLength(0)
                return
            }
            expect(message().placedAt).toBe(state === 'placed' ? 1500 : undefined)
            expect(message().deliveryPending).toBe(['waiting', 'placed', 'expired'].includes(state) ? true : undefined)
            expect(message().invokedAt).toBe(state === 'confirmed' ? 1500 : null)
        }
    )

    it('keeps newer events over a racing snapshot and does not resurrect a cancellation', async () => {
        seed()
        const original = message()
        await refresh([original], 10)
        applyAgyDeliveryEvent({ type: 'messages-provisional', placedAt: 1500, ...attempt() }, cursor(12))
        await refresh([{ ...original, ...pending() }], 11)
        expect(message().placedAt).toBe(1500)
        const cancelled = { type: 'message-cancelled' as const, sessionId, messageId: original.id, localId, deliveryAttempts: { [localId]: 'a' } }
        applyAgyDeliveryEvent(cancelled, cursor(13))
        await refresh([{ ...original, ...pending(), deliveryPlacementActive: true }], 12)
        expect(getMessageWindowState(sessionId).messages).toHaveLength(0)
    })

    it('does not apply an older Cancel to a new server row reusing the local ID', async () => {
        seed()
        const original = message()
        await refresh([original], 10)
        applyAgyDeliveryEvent({ type: 'message-cancelled', sessionId, messageId: original.id, localId }, cursor(11))
        ingestIncomingMessages(sessionId, [{ ...original, id: 'replacement', seq: 2 }], cursor(12))
        applyAgyDeliveryEvent({ type: 'message-cancelled', sessionId, messageId: original.id, localId }, cursor(11))
        expect(getMessageWindowState(sessionId).messages.map(row => row.id)).toEqual(['replacement'])
    })

    it('uses placement validity without restoring the label on a fresh page', async () => {
        seed()
        const original = message()
        clearMessageWindow(sessionId)
        await refresh([{ ...original, ...pending(), deliveryPlacementActive: true }], 10)
        expect(message().placedAt).toBeUndefined()
        expect(message()).toMatchObject({ deliveryPending: true, invokedAt: null })
        await refresh([{ ...original, deliveryAttempt: 'a', deliveryState: 'indeterminate' }], 11)
        expect(message().deliveryPending).toBeUndefined()
    })

    it('applies a Stop outcome that arrives before the reconnect snapshot', async () => {
        seed()
        const original = message()
        await refresh([{ ...original, ...pending() }], 10)
        invalidateMessageWindow(sessionId)
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await response.promise)
        const syncing = syncTailMessages({ getMessages } as unknown as ApiClient, sessionId)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1))

        applyAgyDeliveryEvent({ type: 'messages-indeterminate', ...attempt() }, cursor(6, 'restarted'))
        expect(message()).toMatchObject({ deliveryPending: true, deliveryAttempt: 'a' })
        response.resolve(latest([{ ...original, ...pending() }], 5, 'restarted'))
        await syncing

        expect(message()).toMatchObject({
            deliveryState: 'indeterminate', deliveryAttempt: 'a', deliveryPending: undefined
        })
    })

    it('keeps a queued insertion that arrives during the first latest page request', async () => {
        const response = deferred<MessagesResponse>()
        const getMessages = vi.fn(async () => await response.promise)
        activateMessageWindow(sessionId)
        const syncing = syncTailMessages({ getMessages } as unknown as ApiClient, sessionId)
        await vi.waitFor(() => expect(getMessages).toHaveBeenCalledTimes(1))
        const inserted = {
            id: 'inserted-server', localId: 'inserted-local', seq: 2, createdAt: 2000,
            invokedAt: null, status: 'queued',
            content: { role: 'user', content: { type: 'text', text: 'concurrent prompt' } }
        } as DecryptedMessage

        ingestIncomingMessages(sessionId, [inserted], cursor(12), true)
        response.resolve(latest([], 10))
        await syncing

        expect(getMessageWindowState(sessionId).messages.map(row => row.id)).toEqual(['inserted-server'])
    })

    it('keeps confirmation terminal across a delayed cancellation and uninvoked refetch', async () => {
        seed()
        const original = message()
        applyAgyDeliveryEvent({ type: 'messages-consumed', invokedAt: 1500, steered: true, ...attempt() }, cursor(12))
        applyAgyDeliveryEvent({ type: 'message-cancelled', sessionId, messageId: original.id, localId }, cursor(11))
        await refresh([{ ...original, ...pending(), deliveryPlacementActive: true }], 10)
        expect(message()).toMatchObject({ invokedAt: 1500, steered: true })
        expect(message().placedAt).toBeUndefined()
        expect(message().deliveryPending).toBeUndefined()
    })
})
