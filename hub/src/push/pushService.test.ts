import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import * as webPush from 'web-push'
import { Store } from '../store'
import { PushService, type PushPayload } from './pushService'

const PAYLOAD: PushPayload = { title: 'Ready for input', body: 'agent is waiting' }

const ENDPOINT = 'https://push.example/endpoint-1'

function enroll(store: Store, namespace: string, identity?: { email: string; subject: string }): void {
    store.push.addPushSubscription(namespace, {
        endpoint: ENDPOINT,
        p256dh: 'p256dh-key',
        auth: 'auth-key',
        ...(identity ? { cfAccessEmail: identity.email, cfAccessSub: identity.subject } : {})
    })
}

function makeService(store: Store, users: Record<string, string> | null): PushService {
    const keys = webPush.generateVAPIDKeys()
    return new PushService(keys, 'mailto:test@example.com', store, () => users)
}

describe('PushService.sendToNamespace with Access-bound subscriptions', () => {
    let sendSpy: ReturnType<typeof spyOn>

    afterEach(() => {
        sendSpy.mockRestore()
    })

    it('delivers an Access-enrolled subscription while its email maps to the namespace', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default', { email: 'alice@example.com', subject: 'subject-1' })
        expect(store.push.getPushSubscriptionsByNamespace('default')[0]).toMatchObject({
            endpoint: ENDPOINT,
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'default' })
        const result = await service.sendToNamespace('default', PAYLOAD)

        expect(result).toEqual({ sent: 1, failed: 0, subscriptions: 1 })
        expect(sendSpy).toHaveBeenCalledTimes(1)
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(1)
        store.close()
    })

    it('stops delivering and deletes an Access-enrolled subscription after its email leaves the allowlist', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default', { email: 'alice@example.com', subject: 'subject-1' })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, {})
        const result = await service.sendToNamespace('default', PAYLOAD)

        expect(result).toEqual({ sent: 0, failed: 0, subscriptions: 0 })
        expect(sendSpy).not.toHaveBeenCalled()
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(0)
        store.close()
    })

    it('stops delivering and deletes an Access-enrolled subscription after its email remaps to another namespace', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default', { email: 'alice@example.com', subject: 'subject-1' })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'work' })
        const result = await service.sendToNamespace('default', PAYLOAD)

        expect(result).toEqual({ sent: 0, failed: 0, subscriptions: 0 })
        expect(sendSpy).not.toHaveBeenCalled()
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(0)
        store.close()
    })

    it('keeps delivering an Access-enrolled subscription in the namespace its email remaps to', async () => {
        const store = new Store(':memory:')
        enroll(store, 'work', { email: 'alice@example.com', subject: 'subject-1' })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'work' })
        const result = await service.sendToNamespace('work', PAYLOAD)

        expect(result).toEqual({ sent: 1, failed: 0, subscriptions: 1 })
        expect(store.push.getPushSubscriptionsByNamespace('work')).toHaveLength(1)
        store.close()
    })

    it('delivers token-enrolled subscriptions regardless of the allowlist', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default')
        expect(store.push.getPushSubscriptionsByNamespace('default')[0]).toMatchObject({
            endpoint: ENDPOINT,
            cfAccessEmail: null,
            cfAccessSub: null
        })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, {})
        const result = await service.sendToNamespace('default', PAYLOAD)

        expect(result).toEqual({ sent: 1, failed: 0, subscriptions: 1 })
        expect(sendSpy).toHaveBeenCalledTimes(1)
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(1)
        store.close()
    })

    it('tags an Access-bound subscription payload with the namespace and subject it enrolled for', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default', { email: 'alice@example.com', subject: 'subject-1' })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'default' })
        await service.sendToNamespace('default', PAYLOAD)

        expect(sendSpy).toHaveBeenCalledTimes(1)
        const sentBody = JSON.parse(sendSpy.mock.calls[0][1] as string)
        expect(sentBody).toEqual({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: { ns: 'default', sub: 'subject-1' },
            details: PAYLOAD
        })
        store.close()
    })

    it('sends an unbound subscription in the same namespace the payload without audience', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default')

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, {})
        await service.sendToNamespace('default', PAYLOAD)

        expect(sendSpy).toHaveBeenCalledTimes(1)
        const sentBody = JSON.parse(sendSpy.mock.calls[0][1] as string)
        expect(sentBody).toEqual(PAYLOAD)
        expect(sentBody).not.toHaveProperty('audience')
        store.close()
    })

    it('strips a caller-supplied audience from an unbound delivery and replaces it with the stored identity on a bound one', async () => {
        const store = new Store(':memory:')
        store.push.addPushSubscription('default', {
            endpoint: 'https://push.example/bound',
            p256dh: 'p256dh-bound',
            auth: 'auth-bound',
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })
        store.push.addPushSubscription('default', {
            endpoint: 'https://push.example/unbound',
            p256dh: 'p256dh-unbound',
            auth: 'auth-unbound',
            cfAccessEmail: null,
            cfAccessSub: null
        })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'default' })
        const payload = {
            ...PAYLOAD,
            audience: { ns: 'caller-ns', sub: 'caller-sub' }
        } as PushPayload
        const result = await service.sendToNamespace('default', payload)

        expect(result).toEqual({ sent: 2, failed: 0, subscriptions: 2 })
        expect(sendSpy).toHaveBeenCalledTimes(2)
        const deliveries: Array<{ endpoint: string; body: Record<string, unknown> }> =
            sendSpy.mock.calls.map((call: Parameters<typeof webPush.sendNotification>) => ({
                endpoint: (call[0] as { endpoint: string }).endpoint,
                body: JSON.parse(call[1] as string) as Record<string, unknown>
            }))
        expect(deliveries.find((entry) => entry.endpoint === 'https://push.example/unbound')?.body).toEqual(PAYLOAD)
        expect(deliveries.find((entry) => entry.endpoint === 'https://push.example/bound')?.body).toEqual({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: { ns: 'default', sub: 'subject-1' },
            details: PAYLOAD
        })
        store.close()
    })

    it('tags only the Access-bound subscription when a namespace holds mixed registrations', async () => {
        const store = new Store(':memory:')
        store.push.addPushSubscription('default', {
            endpoint: 'https://push.example/bound',
            p256dh: 'p256dh-bound',
            auth: 'auth-bound',
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })
        store.push.addPushSubscription('default', {
            endpoint: 'https://push.example/unbound',
            p256dh: 'p256dh-unbound',
            auth: 'auth-unbound',
            cfAccessEmail: null,
            cfAccessSub: null
        })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'default' })
        const result = await service.sendToNamespace('default', PAYLOAD)

        expect(result).toEqual({ sent: 2, failed: 0, subscriptions: 2 })
        expect(sendSpy).toHaveBeenCalledTimes(2)
        const deliveries: Array<{ endpoint: string; body: Record<string, unknown> }> =
            sendSpy.mock.calls.map((call: Parameters<typeof webPush.sendNotification>) => ({
                endpoint: (call[0] as { endpoint: string }).endpoint,
                body: JSON.parse(call[1] as string) as Record<string, unknown>
            }))
        expect(deliveries.find((entry) => entry.endpoint === 'https://push.example/bound')?.body).toEqual({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: { ns: 'default', sub: 'subject-1' },
            details: PAYLOAD
        })
        const unboundBody = deliveries.find((entry) => entry.endpoint === 'https://push.example/unbound')?.body
        expect(unboundBody).toEqual(PAYLOAD)
        expect(unboundBody).not.toHaveProperty('audience')
        store.close()
    })

    it('keeps tag, data, icon and badge in the audience-tagged body', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default', { email: 'alice@example.com', subject: 'subject-1' })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'default' })
        const payload = {
            ...PAYLOAD,
            tag: 'session-1',
            icon: '/pwa-192x192.png',
            badge: '/pwa-64x64.png',
            data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1' }
        } as PushPayload
        await service.sendToNamespace('default', payload)

        expect(sendSpy).toHaveBeenCalledTimes(1)
        const sentBody = JSON.parse(sendSpy.mock.calls[0][1] as string)
        expect(sentBody).toEqual({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: { ns: 'default', sub: 'subject-1' },
            details: payload
        })
        store.close()
    })

    it.each([
        { auth: 'auth-key', sent: 1 },
        { auth: 'rotated-key', sent: 0 }
    ])('preserves token authorization after Access re-registration only for unchanged keys ($auth)', async ({ auth, sent }) => {
        const store = new Store(':memory:')
        enroll(store, 'default')
        const allowedUsers: Record<string, string> = { 'alice@example.com': 'default' }
        const service = makeService(store, allowedUsers)
        store.push.addPushSubscription('default', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth,
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        delete allowedUsers['alice@example.com']
        expect(await service.sendToNamespace('default', PAYLOAD)).toEqual({ sent, failed: 0, subscriptions: sent })
        expect(sendSpy).toHaveBeenCalledTimes(sent)
        store.close()
    })

    it('hides Access-bound notification details behind a details field so older service workers only show generic text', async () => {
        const store = new Store(':memory:')
        enroll(store, 'default', { email: 'alice@example.com', subject: 'subject-1' })

        sendSpy = spyOn(webPush, 'sendNotification').mockImplementation(async () => undefined as never)
        const service = makeService(store, { 'alice@example.com': 'default' })
        const detailedPayload = {
            title: 'Permission Request',
            body: 'Deploy secret-project to production?',
            tag: 'session-secret-1',
            icon: '/pwa-192x192.png',
            badge: '/pwa-64x64.png',
            data: { type: 'input-request', sessionId: 'session-secret-1', url: '/sessions/session-secret-1' }
        } as PushPayload
        await service.sendToNamespace('default', detailedPayload)

        expect(sendSpy).toHaveBeenCalledTimes(1)
        const sentBody = JSON.parse(sendSpy.mock.calls[0][1] as string)
        expect(sentBody).toEqual({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: { ns: 'default', sub: 'subject-1' },
            details: detailedPayload
        })
        expect(sentBody.data).toBeUndefined()
        store.close()
    })
})
