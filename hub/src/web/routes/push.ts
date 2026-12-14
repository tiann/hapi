import { Hono, type MiddlewareHandler } from 'hono'
import { z } from 'zod'
import type { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'

const subscriptionSchema = z.object({
    endpoint: z.string().min(1),
    keys: z.object({
        p256dh: z.string().min(1),
        auth: z.string().min(1)
    })
})

const unsubscribeSchema = z.object({
    endpoint: z.string().min(1)
})

/**
 * Reserves the ordering value of a push enrollment POST at the moment the
 * request reaches the hub. Register it before the auth middleware: JWT and
 * Access assertion verification are awaited, so a value reserved after them
 * would follow verification latency rather than arrival order. Competing
 * enrollments of one endpoint are then resolved by arrival order (the later
 * arrival wins, the earlier one gets 409), whatever order they finish
 * authenticating in.
 */
export function createPushEnrollmentOrdering(store: Store): MiddlewareHandler<WebAppEnv> {
    return async (c, next) => {
        if (c.req.method === 'POST') c.set('pushEnrollmentAt', store.push.reserveEnrollmentTime())
        await next()
    }
}

export function createPushRoutes(store: Store, vapidPublicKey: string): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/push/vapid-public-key', (c) => {
        return c.json({ publicKey: vapidPublicKey })
    })

    app.post('/push/subscribe', async (c) => {
        // Reserved on arrival by createPushEnrollmentOrdering; routes mounted
        // without it order by the moment this handler starts.
        const enrolledAt = c.get('pushEnrollmentAt') ?? store.push.reserveEnrollmentTime()
        const json = await c.req.json().catch(() => null)
        const parsed = subscriptionSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const namespace = c.get('namespace')
        const { endpoint, keys } = parsed.data
        // Access-derived sessions bind the registration to the verified
        // identity so delivery can recheck the allowlist; other auth methods
        // stay unbound and are never allowlist-gated.
        const accessIdentity = c.get('authMethod') === 'cloudflareAccess' ? c.get('accessIdentity') : undefined
        const registered = store.push.addPushSubscription(namespace, {
            endpoint,
            p256dh: keys.p256dh,
            auth: keys.auth,
            cfAccessEmail: accessIdentity?.email ?? null,
            cfAccessSub: accessIdentity?.subject ?? null
        }, enrolledAt)
        if (!registered) return c.json({ error: 'Push registration superseded' }, 409)

        return c.json({ ok: true })
    })

    app.delete('/push/subscribe', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = unsubscribeSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const namespace = c.get('namespace')
        store.push.removePushSubscription(namespace, parsed.data.endpoint)
        return c.json({ ok: true })
    })

    return app
}
