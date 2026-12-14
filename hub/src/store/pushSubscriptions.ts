import type { Database } from 'bun:sqlite'

import type { StoredPushSubscription } from './types'

type DbPushSubscriptionRow = {
    id: number
    namespace: string
    endpoint: string
    p256dh: string
    auth: string
    cf_access_email: string | null
    cf_access_sub: string | null
    created_at: number
}

function toStoredPushSubscription(row: DbPushSubscriptionRow): StoredPushSubscription {
    return {
        id: row.id,
        namespace: row.namespace,
        endpoint: row.endpoint,
        p256dh: row.p256dh,
        auth: row.auth,
        cfAccessEmail: row.cf_access_email,
        cfAccessSub: row.cf_access_sub,
        createdAt: row.created_at
    }
}

export type PushSubscriptionIdentity = {
    /** Verified Access email; null for token/passkey/Telegram enrollments. */
    cfAccessEmail?: string | null
    cfAccessSub?: string | null
}

export function addPushSubscription(
    db: Database,
    namespace: string,
    subscription: { endpoint: string; p256dh: string; auth: string } & PushSubscriptionIdentity,
    enrolledAt: number,
): boolean {
    return db.transaction(() => {
        if (subscription.cfAccessEmail) {
            // Check before either the cross-namespace delete or the upsert.
            const newer = db.query(`
                SELECT 1 FROM push_subscriptions
                WHERE endpoint = ? AND p256dh = ? AND auth = ?
                  AND cf_access_email IS NOT NULL AND created_at > ?
                LIMIT 1
            `).get(subscription.endpoint, subscription.p256dh, subscription.auth, enrolledAt)
            if (newer) return false

            // A browser holds one Access identity at a time and its push
            // subscription follows it: re-enrolling the same browser
            // subscription (same endpoint and keys) under a new namespace
            // retires the prior Access-bound enrollment so the browser stops
            // receiving the previous account's notifications. Matching the
            // delivery keys keeps an endpoint URL alone from retiring another
            // namespace's enrollment, and rows without an Access identity
            // (token/passkey/Telegram) carry independent authorization and
            // are never touched here.
            db.prepare(`
                DELETE FROM push_subscriptions
                WHERE endpoint = @endpoint
                  AND namespace != @namespace
                  AND cf_access_email IS NOT NULL
                  AND p256dh = @p256dh
                  AND auth = @auth
            `).run({
                endpoint: subscription.endpoint,
                namespace,
                p256dh: subscription.p256dh,
                auth: subscription.auth
            })
        }
        // The same endpoint and keys already have independent authorization.
        db.prepare(`
            INSERT INTO push_subscriptions (
                namespace, endpoint, p256dh, auth, cf_access_email, cf_access_sub, created_at
            ) VALUES (
                @namespace, @endpoint, @p256dh, @auth, @cf_access_email, @cf_access_sub, @created_at
            )
            ON CONFLICT(namespace, endpoint)
            DO UPDATE SET
                p256dh = excluded.p256dh,
                auth = excluded.auth,
                cf_access_email = CASE
                    WHEN push_subscriptions.cf_access_email IS NULL AND push_subscriptions.cf_access_sub IS NULL
                        AND (push_subscriptions.p256dh, push_subscriptions.auth) = (excluded.p256dh, excluded.auth)
                    THEN NULL ELSE excluded.cf_access_email END,
                cf_access_sub = CASE
                    WHEN push_subscriptions.cf_access_email IS NULL AND push_subscriptions.cf_access_sub IS NULL
                        AND (push_subscriptions.p256dh, push_subscriptions.auth) = (excluded.p256dh, excluded.auth)
                    THEN NULL ELSE excluded.cf_access_sub END,
                created_at = excluded.created_at
        `).run({
            namespace,
            endpoint: subscription.endpoint,
            p256dh: subscription.p256dh,
            auth: subscription.auth,
            cf_access_email: subscription.cfAccessEmail ?? null,
            cf_access_sub: subscription.cfAccessSub ?? null,
            created_at: enrolledAt
        })
        return true
    })()
}

export function removePushSubscription(db: Database, namespace: string, endpoint: string): void {
    db.prepare(
        'DELETE FROM push_subscriptions WHERE namespace = ? AND endpoint = ?'
    ).run(namespace, endpoint)
}

export function getPushSubscriptionsByNamespace(
    db: Database,
    namespace: string
): StoredPushSubscription[] {
    const rows = db.prepare(
        'SELECT * FROM push_subscriptions WHERE namespace = ? ORDER BY created_at DESC'
    ).all(namespace) as DbPushSubscriptionRow[]
    return rows.map(toStoredPushSubscription)
}
