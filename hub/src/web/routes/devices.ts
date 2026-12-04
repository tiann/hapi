import { Hono } from 'hono'
import { z } from 'zod'
import type { Store } from '../../store'
import type { WebAppEnv } from '../middleware/auth'

const PUSH_KEY_BYTES = 32

/**
 * Strict base64 -> exactly 32 bytes, or null. `Buffer.from(_, 'base64')`
 * silently skips invalid characters, so an alphabet check comes first -
 * otherwise garbage like `"!!!!" + 43 chars` could sneak past the length
 * gate and register an undecryptable key.
 */
function decodePushKey(pushKey: string): Buffer | null {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(pushKey)) {
        return null
    }
    const decoded = Buffer.from(pushKey, 'base64')
    return decoded.length === PUSH_KEY_BYTES ? decoded : null
}

const pushPreferencesSchema = z.object({
    ready: z.boolean().optional(),
    permissionRequest: z.boolean().optional(),
    inputRequest: z.boolean().optional(),
    modelError: z.boolean().optional()
})

const registerSchema = z.object({
    token: z.string().min(1),
    platform: z.enum(['phone', 'wear', 'ios']),
    deviceId: z.string().min(1).max(128),
    /**
     * Base64 of 32 device-generated random bytes. Required for iOS;
     * optional for phone (old direct-FCM clients), ignored for Wear.
     */
    pushKey: z.string().optional(),
    /**
     * Optional per-device push event filter. Omitted keys default to true;
     * omitting the object entirely preserves any previously saved filter.
     */
    preferences: pushPreferencesSchema.optional()
}).superRefine((data, ctx) => {
    if (data.platform === 'wear' || (data.platform === 'phone' && data.pushKey === undefined)) {
        return
    }
    if (!data.pushKey || decodePushKey(data.pushKey) === null) {
        ctx.addIssue({
            code: 'custom',
            path: ['pushKey'],
            message: 'pushKey must be base64 of exactly 32 bytes (required for ios)'
        })
    }
})

const unregisterSchema = z.object({
    token: z.string().min(1)
})

export function createDevicesRoutes(store: Store, hubId?: string): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.post('/devices/register', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = registerSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const namespace = c.get('namespace')
        const { token, platform, deviceId, pushKey, preferences } = parsed.data
        // Access-derived sessions bind the registration to the verified
        // identity so delivery can recheck the allowlist; other auth methods
        // stay unbound and are never allowlist-gated.
        const accessIdentity = c.get('authMethod') === 'cloudflareAccess' ? c.get('accessIdentity') : undefined
        const identity = {
            cfAccessEmail: accessIdentity?.email ?? null,
            cfAccessSub: accessIdentity?.subject ?? null
        }
        if (platform !== 'wear' && pushKey !== undefined) {
            // Store the canonical re-encoding so the send path always
            // decodes cleanly regardless of the client's padding style.
            const decoded = decodePushKey(pushKey ?? '')!
            store.fcm.upsertDevice(namespace, {
                token,
                platform,
                deviceId,
                pushKey: decoded.toString('base64'),
                preferences,
                ...identity
            })
        } else {
            store.fcm.upsertDevice(namespace, { token, platform, deviceId, preferences, ...identity })
        }
        return c.json(hubId ? { ok: true, hubId } : { ok: true })
    })

    app.delete('/devices/register', async (c) => {
        const json = await c.req.json().catch(() => null)
        const parsed = unregisterSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.flatten() }, 400)
        }

        const namespace = c.get('namespace')
        store.fcm.removeDeviceByToken(namespace, parsed.data.token)
        return c.json({ ok: true })
    })

    return app
}
