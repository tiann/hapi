import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import type { CloudflareAccessConfig } from '../../config/cloudflareAccess'
import { Store } from '../../store'
import { createCloudflareAccessVerifier, type CloudflareAccessVerifier } from '../cloudflareAccess'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { createPushEnrollmentOrdering, createPushRoutes } from './push'

const JWT_SECRET = new TextEncoder().encode('test-secret')

const CF_CONFIG: CloudflareAccessConfig = {
    teamDomain: 'synthetic.cloudflareaccess.com',
    audience: 'synthetic-audience',
    users: { 'alice@example.com': 'default', 'bob@example.com': 'work' }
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
    test('a delayed authenticated enrollment cannot replace a newer registration for the same browser', async () => {
        const store = new Store(':memory:')
        const app = new Hono<WebAppEnv>()
        let release!: () => void
        const pendingBody = new Promise<void>((resolve) => { release = resolve })
        app.use('*', async (c, next) => {
            const namespace = c.req.header('x-test-namespace')!
            c.set('namespace', namespace)
            c.set('authMethod', 'cloudflareAccess')
            c.set('accessIdentity', { subject: namespace, email: `${namespace}@example.com` })
            if (namespace === 'old') {
                const json = c.req.json.bind(c.req)
                c.req.json = async () => {
                    await pendingBody
                    return json()
                }
            }
            await next()
        })
        app.route('/api', createPushRoutes(store, 'test-vapid-public-key'))
        const subscribe = (namespace: string) => app.request('/api/push/subscribe', {
            method: 'POST', headers: { 'x-test-namespace': namespace }, body: JSON.stringify(SUBSCRIBE_BODY)
        })
        try {
            const delayed = subscribe('old')
            expect((await subscribe('current')).status).toBe(200)
            release()
            expect((await delayed).status).toBe(409)
            expect(store.push.getPushSubscriptionsByNamespace('current')).toHaveLength(1)
            expect(store.push.getPushSubscriptionsByNamespace('old')).toHaveLength(0)
        } finally {
            release()
            store.close()
        }
    })

    test('orders an enrollment by arrival even when its authentication finishes later', async () => {
        const store = new Store(':memory:')
        const app = new Hono<WebAppEnv>()
        let release!: () => void
        const pendingAuth = new Promise<void>((resolve) => { release = resolve })
        app.use('/api/push/subscribe', createPushEnrollmentOrdering(store))
        app.use('/api/*', async (c, next) => {
            const namespace = c.req.header('x-test-namespace')!
            // Verification of the outgoing account is slow (JWT/Access
            // assertion lookup); the incoming account's is not.
            if (namespace === 'old') await pendingAuth
            c.set('namespace', namespace)
            c.set('authMethod', 'cloudflareAccess')
            c.set('accessIdentity', { subject: namespace, email: `${namespace}@example.com` })
            await next()
        })
        app.route('/api', createPushRoutes(store, 'test-vapid-public-key'))
        const subscribe = (namespace: string) => app.request('/api/push/subscribe', {
            method: 'POST', headers: { 'x-test-namespace': namespace }, body: JSON.stringify(SUBSCRIBE_BODY)
        })
        try {
            const delayed = subscribe('old')
            expect((await subscribe('current')).status).toBe(200)
            release()
            expect((await delayed).status).toBe(409)
            expect(store.push.getPushSubscriptionsByNamespace('current')).toHaveLength(1)
            expect(store.push.getPushSubscriptionsByNamespace('old')).toHaveLength(0)
        } finally {
            release()
            store.close()
        }
    })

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

    test('a browser switching between two allowlisted namespaces replaces the prior Access enrollment', async () => {
        const store = new Store(':memory:')
        const app = createApp(store, { cloudflareAccessVerifier: await localVerifier() })
        const endpoint = 'https://push.example/endpoint-switch'
        const aliceAssertion = await signAccessAssertion()
        const aliceToken = await signHapiToken({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'subject-1', cfAccessEmail: 'alice@example.com' })
        const bobAssertion = await signAccessAssertion({ sub: 'subject-2', email: 'bob@example.com' })
        const bobToken = await signHapiToken({ uid: 1, ns: 'work', authMethod: 'cloudflareAccess', cfAccessSub: 'subject-2', cfAccessEmail: 'bob@example.com' })
        const subscribe = (token: string, assertion: string) => app.request('/api/push/subscribe', {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'Cf-Access-Jwt-Assertion': assertion,
                'content-type': 'application/json'
            },
            body: JSON.stringify({ endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } })
        })

        expect((await subscribe(aliceToken, aliceAssertion)).status).toBe(200)
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(1)

        // The same browser endpoint re-enrolls under Bob in another namespace.
        expect((await subscribe(bobToken, bobAssertion)).status).toBe(200)
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(0)
        expect(store.push.getPushSubscriptionsByNamespace('work')).toEqual([
            expect.objectContaining({ endpoint, cfAccessEmail: 'bob@example.com', cfAccessSub: 'subject-2' })
        ])
        store.close()
    })

    test('a namespace switch preserves an independently authorized enrollment of the same browser endpoint', async () => {
        const store = new Store(':memory:')
        const app = createApp(store, { cloudflareAccessVerifier: await localVerifier() })
        const endpoint = 'https://push.example/endpoint-mixed'
        const plainToken = await signHapiToken({ uid: 2, ns: 'default' })
        const bobAssertion = await signAccessAssertion({ sub: 'subject-2', email: 'bob@example.com' })
        const bobToken = await signHapiToken({ uid: 1, ns: 'work', authMethod: 'cloudflareAccess', cfAccessSub: 'subject-2', cfAccessEmail: 'bob@example.com' })

        expect((await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: { authorization: `Bearer ${plainToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } })
        })).status).toBe(200)

        expect((await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: {
                authorization: `Bearer ${bobToken}`,
                'Cf-Access-Jwt-Assertion': bobAssertion,
                'content-type': 'application/json'
            },
            body: JSON.stringify({ endpoint, keys: { p256dh: 'p256dh-key', auth: 'auth-key' } })
        })).status).toBe(200)

        // The token enrollment was authorized independently and survives the
        // Access re-enrollment in the other namespace.
        const tokenRows = store.push.getPushSubscriptionsByNamespace('default')
        expect(tokenRows).toHaveLength(1)
        expect(tokenRows[0]).toMatchObject({ endpoint, cfAccessEmail: null, cfAccessSub: null })
        expect(store.push.getPushSubscriptionsByNamespace('work')).toHaveLength(1)
        store.close()
    })

    test('an endpoint URL alone cannot retire another namespace Access enrollment', async () => {
        const store = new Store(':memory:')
        const app = createApp(store, { cloudflareAccessVerifier: await localVerifier() })
        const endpoint = 'https://push.example/endpoint-victim'
        const bobAssertion = await signAccessAssertion({ sub: 'subject-2', email: 'bob@example.com' })
        const bobToken = await signHapiToken({ uid: 1, ns: 'work', authMethod: 'cloudflareAccess', cfAccessSub: 'subject-2', cfAccessEmail: 'bob@example.com' })
        const aliceAssertion = await signAccessAssertion()
        const aliceToken = await signHapiToken({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessSub: 'subject-1', cfAccessEmail: 'alice@example.com' })

        // The victim enrolls the browser subscription in the work namespace.
        expect((await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: {
                authorization: `Bearer ${bobToken}`,
                'Cf-Access-Jwt-Assertion': bobAssertion,
                'content-type': 'application/json'
            },
            body: JSON.stringify({ endpoint, keys: { p256dh: 'victim-p256dh', auth: 'victim-auth' } })
        })).status).toBe(200)

        // Another allowlisted account that only knows the endpoint URL
        // enrolls it with its own subscription keys; the victim's row stays.
        expect((await app.request('/api/push/subscribe', {
            method: 'POST',
            headers: {
                authorization: `Bearer ${aliceToken}`,
                'Cf-Access-Jwt-Assertion': aliceAssertion,
                'content-type': 'application/json'
            },
            body: JSON.stringify({ endpoint, keys: { p256dh: 'attacker-p256dh', auth: 'attacker-auth' } })
        })).status).toBe(200)

        const victimRows = store.push.getPushSubscriptionsByNamespace('work')
        expect(victimRows).toHaveLength(1)
        expect(victimRows[0]).toMatchObject({ endpoint, cfAccessEmail: 'bob@example.com', p256dh: 'victim-p256dh', auth: 'victim-auth' })
        expect(store.push.getPushSubscriptionsByNamespace('default')).toHaveLength(1)
        store.close()
    })
})
