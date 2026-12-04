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
})
