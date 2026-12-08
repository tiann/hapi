import { describe, expect, it } from 'bun:test'
import { Store } from './index'

const ENDPOINT = 'https://push.example/endpoint-1'

describe('pushSubscriptions upsert', () => {
    it('replaces the prior Access-bound enrollment when the same browser endpoint enrolls in another namespace', () => {
        const store = new Store(':memory:')
        store.push.addPushSubscription('default', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })

        store.push.addPushSubscription('work', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'bob@example.com',
            cfAccessSub: 'subject-2'
        })

        // The endpoint follows the browser's current Access identity: the
        // previous account must stop receiving notifications.
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(0)
        expect(store.push.getPushSubscriptionsByNamespace('work')).toEqual([
            expect.objectContaining({
                endpoint: ENDPOINT,
                cfAccessEmail: 'bob@example.com',
                cfAccessSub: 'subject-2'
            })
        ])
        store.close()
    })

    it('preserves an independently authorized enrollment when an Access identity enrolls the same endpoint elsewhere', () => {
        const store = new Store(':memory:')
        store.push.addPushSubscription('default', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key'
        })

        store.push.addPushSubscription('work', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'bob@example.com',
            cfAccessSub: 'subject-2'
        })

        const tokenRows = store.push.getPushSubscriptionsByNamespace('default')
        expect(tokenRows).toHaveLength(1)
        expect(tokenRows[0]).toMatchObject({ cfAccessEmail: null, cfAccessSub: null })
        expect(store.push.getPushSubscriptionsByNamespace('work')).toHaveLength(1)
        store.close()
    })

    it('keeps other endpoints in the prior namespace untouched', () => {
        const store = new Store(':memory:')
        store.push.addPushSubscription('default', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })
        store.push.addPushSubscription('default', {
            endpoint: 'https://push.example/endpoint-2',
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })

        store.push.addPushSubscription('work', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'bob@example.com',
            cfAccessSub: 'subject-2'
        })

        expect(store.push.getPushSubscriptionsByNamespace('default').map((row) => row.endpoint))
            .toEqual(['https://push.example/endpoint-2'])
        store.close()
    })

    it('updates the identity in place when the same namespace re-enrolls under a different Access identity', () => {
        const store = new Store(':memory:')
        store.push.addPushSubscription('default', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })

        store.push.addPushSubscription('default', {
            endpoint: ENDPOINT,
            p256dh: 'p256dh-key',
            auth: 'auth-key',
            cfAccessEmail: 'carol@example.com',
            cfAccessSub: 'subject-3'
        })

        const rows = store.push.getPushSubscriptionsByNamespace('default')
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ cfAccessEmail: 'carol@example.com', cfAccessSub: 'subject-3' })
        store.close()
    })

    it('does not retire another namespace enrollment when the enrollment keys differ', () => {
        const store = new Store(':memory:')
        store.push.addPushSubscription('default', {
            endpoint: ENDPOINT,
            p256dh: 'victim-p256dh',
            auth: 'victim-auth',
            cfAccessEmail: 'alice@example.com',
            cfAccessSub: 'subject-1'
        })

        // A different Access identity reusing only the endpoint URL (its own
        // subscription keys) must not remove the other namespace's row.
        store.push.addPushSubscription('work', {
            endpoint: ENDPOINT,
            p256dh: 'attacker-p256dh',
            auth: 'attacker-auth',
            cfAccessEmail: 'bob@example.com',
            cfAccessSub: 'subject-2'
        })

        const victimRows = store.push.getPushSubscriptionsByNamespace('default')
        expect(victimRows).toHaveLength(1)
        expect(victimRows[0]).toMatchObject({
            cfAccessEmail: 'alice@example.com',
            p256dh: 'victim-p256dh',
            auth: 'victim-auth'
        })
        expect(store.push.getPushSubscriptionsByNamespace('work')).toHaveLength(1)
        store.close()
    })
})
