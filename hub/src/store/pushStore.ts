import type { Database } from 'bun:sqlite'

import type { StoredPushSubscription } from './types'
import { addPushSubscription, getPushSubscriptionsByNamespace, removePushSubscription, type PushSubscriptionIdentity } from './pushSubscriptions'

export class PushStore {
    private readonly db: Database
    private lastEnrollmentAt: number

    constructor(db: Database) {
        this.db = db
        const row = db.query('SELECT MAX(created_at) AS latest FROM push_subscriptions').get() as { latest: number | null }
        this.lastEnrollmentAt = row.latest ?? 0
    }

    // The enrollment route reserves a time when the request reaches the hub,
    // before authentication or body parsing can delay it. A slow request
    // therefore keeps its arrival position, not the position of when it
    // commits. Reservations are strictly increasing, so same-millisecond
    // requests still get distinct, ordered times.
    reserveEnrollmentTime(): number {
        this.lastEnrollmentAt = Math.max(Date.now(), this.lastEnrollmentAt + 1)
        return this.lastEnrollmentAt
    }

    addPushSubscription(
        namespace: string,
        subscription: { endpoint: string; p256dh: string; auth: string } & PushSubscriptionIdentity,
        enrolledAt = this.reserveEnrollmentTime(),
    ): boolean {
        return addPushSubscription(this.db, namespace, subscription, enrolledAt)
    }

    removePushSubscription(namespace: string, endpoint: string): void {
        removePushSubscription(this.db, namespace, endpoint)
    }

    getPushSubscriptionsByNamespace(namespace: string): StoredPushSubscription[] {
        return getPushSubscriptionsByNamespace(this.db, namespace)
    }
}
