import * as webPush from 'web-push'
import type { Store } from '../store'
import type { VapidKeys } from '../config/vapidKeys'
import {
    configurationAccessAllowlist,
    deliverableRegistrations,
    deliveryAccessAllowlist,
    type AccessAllowlistSource
} from '../config/accessAllowlist'
import type { StoredPushSubscription } from '../store/types'

export type PushPayload = {
    title: string
    body: string
    tag?: string
    /**
     * Identity a push registration was enrolled for. The service worker withholds
     * notification content when the payload's audience does not match the
     * identity the app currently holds, so a stale registration cannot surface
     * another account's session names. Set by the hub for Access-bound
     * subscriptions only; absent for token-bound ones.
     */
    audience?: { ns: string; sub: string }
    data?: {
        type: string
        sessionId: string
        url: string
        /** First pending request id; input-request uses it for correlation, never approval. */
        requestId?: string
    }
}

type PushSubscription = {
    endpoint: string
    keys: {
        p256dh: string
        auth: string
    }
}

export class PushService {
    constructor(
        private readonly vapidKeys: VapidKeys,
        private readonly subject: string,
        private readonly store: Store,
        /** Allowlist source override (tests only); defaults to the live configuration. */
        private readonly getAccessAllowlist: AccessAllowlistSource = configurationAccessAllowlist
    ) {
        webPush.setVapidDetails(this.subject, this.vapidKeys.publicKey, this.vapidKeys.privateKey)
    }

    async sendToNamespace(namespace: string, payload: PushPayload): Promise<{ sent: number; failed: number; subscriptions: number }> {
        const enrolled = this.store.push.getPushSubscriptionsByNamespace(namespace)
        // Access-bound registrations recheck the current email-to-namespace
        // allowlist at send time: enrollment happened under an Access session,
        // so a verified email that left the allowlist must stop receiving, and
        // its stale registration is deleted.
        const allowlist = deliveryAccessAllowlist(enrolled, this.getAccessAllowlist)
        const subscriptions = deliverableRegistrations(namespace, enrolled, allowlist, (subscription) => {
            this.store.push.removePushSubscription(namespace, subscription.endpoint)
        })
        if (subscriptions.length === 0) {
            return { sent: 0, failed: 0, subscriptions: 0 }
        }

        // The audience tag is derived from the stored subscription, never from
        // the caller's payload: an Access-bound registration sends generic
        // top-level fields (so pre-upgrade service workers never reveal session
        // details) and places detailed content in `details`, which the updated
        // worker shows only after matching `audience`. Unbound registrations
        // receive the original payload byte-for-byte unchanged with any
        // caller-supplied `audience` or `details` stripped.
        const {
            audience: _callerAudience,
            details: _callerDetails,
            ...payloadWithoutAudience
        } = payload as PushPayload & { details?: unknown }
        const plainBody = JSON.stringify(payloadWithoutAudience)
        const results = await Promise.all(subscriptions.map((subscription) => {
            const body = subscription.cfAccessSub
                ? JSON.stringify({
                    title: 'HAPI',
                    body: 'New activity',
                    tag: 'push-audience-gated',
                    audience: { ns: namespace, sub: subscription.cfAccessSub },
                    details: payloadWithoutAudience
                })
                : plainBody
            return this.sendToSubscription(namespace, subscription, body)
        }))
        let sent = 0
        let failed = 0
        for (const result of results) {
            if (result === 'sent') {
                sent++
            } else {
                failed++
            }
        }
        return { sent, failed, subscriptions: subscriptions.length }
    }

    private async sendToSubscription(
        namespace: string,
        subscription: StoredPushSubscription,
        body: string
    ): Promise<'sent' | 'failed'> {
        const pushSubscription: PushSubscription = {
            endpoint: subscription.endpoint,
            keys: {
                p256dh: subscription.p256dh,
                auth: subscription.auth
            }
        }

        try {
            await webPush.sendNotification(pushSubscription, body)
            return 'sent'
        } catch (error) {
            const statusCode = typeof (error as { statusCode?: unknown }).statusCode === 'number'
                ? (error as { statusCode: number }).statusCode
                : null

            if (statusCode === 410) {
                this.store.push.removePushSubscription(namespace, subscription.endpoint)
                return 'failed'
            }

            console.error('[PushService] Failed to send notification:', error)
            return 'failed'
        }
    }
}
