import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import type { CloudflareAccessConfig } from '../../config/cloudflareAccess'
import { Store } from '../../store'
import { createCloudflareAccessVerifier, type CloudflareAccessVerifier } from '../cloudflareAccess'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { createPushRoutes } from './push'

const JWT_SECRET = new TextEncoder().encode('test-secret')

const CF_CONFIG: CloudflareAccessConfig = {
    teamDomain: 'synthetic.cloudflareaccess.com',
    audience: 'synthetic-audience',
    users: { 'alice@example.com': 'default' }
}

const ISSUER = 'https://synthetic.cloudflareaccess.com'

let keyPair: { publicKey: CryptoKey; privateKey: CryptoKey }
let jwks: { keys: Array<Record<string, string>> }

async function initKeys() {
    if (keyPair) return
    keyPair = await generateKeyPair('RS256')
    jwks = { keys: [await exportJWK(keyPair.publicKey) as unknown as Record<string, string>] }
}

async function localVerifier(): Promise<CloudflareAccessVerifier> {
    await initKeys()
    return createCloudflareAccessVerifier(CF_CONFIG, { keyResolver: createLocalJWKSet(jwks) })
}

async function signAccessAssertion(claims: Record<string, unknown> = {}): Promise<string> {
    return await new SignJWT({ sub: 'subject-1', email: 'alice@example.com', ...claims })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuer(ISSUER)
        .setAudience(CF_CONFIG.audience)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(keyPair.privateKey)
}

async function signHapiToken(payload: Record<string, unknown>): Promise<string> {
    return await new SignJWT(payload)
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(JWT_SECRET)
}

function createApp(store: Store, options: { cloudflareAccessVerifier?: CloudflareAccessVerifier | null } = {}) {
    const app = new Hono<WebAppEnv>()
    app.use('*', createAuthMiddleware(JWT_SECRET, options))
    app.route('/api', createPushRoutes(store, 'test-vapid-public-key'))
    return app
}

const SUBSCRIBE_BODY = {
    endpoint: 'https://push.example/endpoint-1',
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' }
}

describe('push routes with Access identity binding', () => {
    test('binds an Access-derived subscription to the verified identity', async () => {
        const store = new Store(':memory:')
        const app = createApp(store, { cloudflareAccessVerifier: await localVerifier() })
        const assertion = await signAccessAssertion()
        const token = await signHapiToken({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'subject-1', cfAccessEmail: 'alice@example.com' })

        const res = await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'Cf-Access-Jwt-Assertion': assertion,
                'content-type': 'application/json'
            },
            body: JSON.stringify(SUBSCRIBE_BODY)
        })

        expect(res.status).toBe(200)
        expect(store.push.getPushSubscriptionsByNamespace('default')).toEqual([
            expect.objectContaining({
                endpoint: SUBSCRIBE_BODY.endpoint,
                cfAccessEmail: 'alice@example.com',
                cfAccessSub: 'subject-1'
            })
        ])
        store.close()
    })

    test('keeps token-enrolled subscriptions unbound', async () => {
        const store = new Store(':memory:')
        const app = createApp(store)
        const token = await signHapiToken({ uid: 2, ns: 'default' })

        const res = await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(SUBSCRIBE_BODY)
        })

        expect(res.status).toBe(200)
        expect(store.push.getPushSubscriptionsByNamespace('default')).toEqual([
            expect.objectContaining({ endpoint: SUBSCRIBE_BODY.endpoint, cfAccessEmail: null, cfAccessSub: null })
        ])
        store.close()
    })

    test('re-subscribing with a token clears an earlier Access binding', async () => {
        const store = new Store(':memory:')
        const app = createApp(store, { cloudflareAccessVerifier: await localVerifier() })
        const assertion = await signAccessAssertion()
        const accessToken = await signHapiToken({ uid: 3, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'subject-1', cfAccessEmail: 'alice@example.com' })
        const plainToken = await signHapiToken({ uid: 3, ns: 'default' })
        const accessHeaders = {
            authorization: `Bearer ${accessToken}`,
            'Cf-Access-Jwt-Assertion': assertion,
            'content-type': 'application/json'
        }

        expect((await app.request('/api/push/subscribe', { method: 'POST', headers: accessHeaders, body: JSON.stringify(SUBSCRIBE_BODY) })).status).toBe(200)
        expect(store.push.getPushSubscriptionsByNamespace('default')[0]).toMatchObject({ cfAccessEmail: 'alice@example.com' })

        expect((await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: { authorization: `Bearer ${plainToken}`, 'content-type': 'application/json' },
            body: JSON.stringify(SUBSCRIBE_BODY)
        })).status).toBe(200)
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(1)
        expect(store.push.getPushSubscriptionsByNamespace('default')[0]).toMatchObject({ cfAccessEmail: null, cfAccessSub: null })
        store.close()
    })
})
