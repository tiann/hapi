import { describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'

import { Store } from '../store'
import { canonicalJson, decryptEnvelope } from '../push-native/envelope'
import { IosPushService, buildCollapseId, type IosPushNotificationPayload } from './iosPushService'
import type { EncryptedPushRequest, NativePushSendOutcome, EncryptedPushTransport } from '../push-native/transport'

function makePayload(overrides: Partial<IosPushNotificationPayload> = {}): IosPushNotificationPayload {
    return {
        type: 'ready',
        sessionId: 's1',
        sessionName: 'Demo',
        url: '/sessions/s1',
        title: 'HAPI',
        body: 'Ready for input',
        severity: 'info',
        contractVersion: '1',
        ...overrides
    }
}

type ScriptedTransport = EncryptedPushTransport & { requests: EncryptedPushRequest[] }

function makeTransport(outcomeFor: (request: EncryptedPushRequest) => NativePushSendOutcome): ScriptedTransport {
    const requests: EncryptedPushRequest[] = []
    return {
        requests,
        async send(request: EncryptedPushRequest) {
            requests.push(request)
            return outcomeFor(request)
        }
    }
}

function registerIosDevice(store: Store, namespace: string, token: string, deviceId: string): Buffer {
    const key = randomBytes(32)
    store.fcm.upsertDevice(namespace, {
        token,
        platform: 'ios',
        deviceId,
        pushKey: key.toString('base64')
    })
    return key
}

describe('IosPushService.sendToNamespace', () => {
    it('encrypts the canonical payload per device key and sends with collapse id + priority 10', async () => {
        const store = new Store(':memory:')
        const key = registerIosDevice(store, 'default', 'tok-1', 'iphone-1')
        const transport = makeTransport(() => 'sent')
        const service = new IosPushService(transport, store)

        const payload = makePayload({ requestId: 'req-7', type: 'permission-request' })
        const result = await service.sendToNamespace('default', payload)

        expect(result).toEqual({ sent: 1, failed: 0, invalidTokens: [] })
        expect(transport.requests).toHaveLength(1)
        const request = transport.requests[0]
        expect(request.token).toBe('tok-1')
        expect(request.collapseId).toBe('permission-request-s1')
        expect(request.priority).toBe(10)

        // The envelope decrypts (only) under this device's key, to the
        // canonical-JSON serialization of the payload.
        const plaintext = decryptEnvelope(key, request.envelope)
        expect(plaintext).toBe(canonicalJson(payload))
        expect(JSON.parse(plaintext)).toEqual({
            body: 'Ready for input',
            contractVersion: '1',
            requestId: 'req-7',
            sessionId: 's1',
            sessionName: 'Demo',
            severity: 'info',
            title: 'HAPI',
            type: 'permission-request',
            url: '/sessions/s1'
        })
    })

    it('each device gets an envelope only its own key can open', async () => {
        const store = new Store(':memory:')
        const keyA = registerIosDevice(store, 'default', 'tok-a', 'iphone-a')
        const keyB = registerIosDevice(store, 'default', 'tok-b', 'iphone-b')
        const transport = makeTransport(() => 'sent')
        const service = new IosPushService(transport, store)

        await service.sendToNamespace('default', makePayload())

        expect(transport.requests).toHaveLength(2)
        const byToken = new Map(transport.requests.map((r) => [r.token, r.envelope]))
        expect(decryptEnvelope(keyA, byToken.get('tok-a')!)).toBe(canonicalJson(makePayload()))
        expect(decryptEnvelope(keyB, byToken.get('tok-b')!)).toBe(canonicalJson(makePayload()))
        expect(() => decryptEnvelope(keyA, byToken.get('tok-b')!)).toThrow()
        expect(() => decryptEnvelope(keyB, byToken.get('tok-a')!)).toThrow()
    })

    it('prunes the device row on invalid outcome and keeps it on failed', async () => {
        const store = new Store(':memory:')
        registerIosDevice(store, 'default', 'dead-token', 'iphone-dead')
        registerIosDevice(store, 'default', 'flaky-token', 'iphone-flaky')
        const transport = makeTransport((request) =>
            request.token === 'dead-token' ? 'invalid' : 'failed'
        )
        const service = new IosPushService(transport, store)

        const result = await service.sendToNamespace('default', makePayload())

        expect(result.sent).toBe(0)
        expect(result.failed).toBe(2)
        expect(result.invalidTokens).toEqual(['dead-token'])
        const remaining = store.fcm.getDevicesByNamespace('default', ['ios'])
        expect(remaining).toHaveLength(1)
        expect(remaining[0].token).toBe('flaky-token')
    })

    it('returns zero counts and skips the transport when the namespace has no ios devices', async () => {
        const store = new Store(':memory:')
        // Android rows must not leak into the iOS pipeline.
        store.fcm.upsertDevice('default', { token: 'fcm-tok', platform: 'phone', deviceId: 'pixel-1' })
        const transport = makeTransport(() => 'sent')
        const service = new IosPushService(transport, store)

        const result = await service.sendToNamespace('default', makePayload())

        expect(result).toEqual({ sent: 0, failed: 0, invalidTokens: [] })
        expect(transport.requests).toHaveLength(0)
    })

    it('prunes a row whose stored pushKey is corrupt without calling the transport', async () => {
        const store = new Store(':memory:')
        // Store layer accepts what it is given; the route normally validates.
        store.fcm.upsertDevice('default', {
            token: 'corrupt-token',
            platform: 'ios',
            deviceId: 'iphone-corrupt',
            pushKey: Buffer.from('too-short').toString('base64')
        })
        const transport = makeTransport(() => 'sent')
        const service = new IosPushService(transport, store)

        const result = await service.sendToNamespace('default', makePayload())

        expect(result.invalidTokens).toEqual(['corrupt-token'])
        expect(transport.requests).toHaveLength(0)
        expect(store.fcm.getDevicesByNamespace('default', ['ios'])).toHaveLength(0)
    })

    it('treats a transport throw as transient failure (device kept)', async () => {
        const store = new Store(':memory:')
        registerIosDevice(store, 'default', 'tok-1', 'iphone-1')
        const transport: EncryptedPushTransport = {
            async send() {
                throw new Error('boom')
            }
        }
        const service = new IosPushService(transport, store)

        const result = await service.sendToNamespace('default', makePayload())

        expect(result).toEqual({ sent: 0, failed: 1, invalidTokens: [] })
        expect(store.fcm.getDevicesByNamespace('default', ['ios'])).toHaveLength(1)
    })

    it('drops undefined optional fields from the encrypted plaintext', async () => {
        const store = new Store(':memory:')
        const key = registerIosDevice(store, 'default', 'tok-1', 'iphone-1')
        const transport = makeTransport(() => 'sent')
        const service = new IosPushService(transport, store)

        await service.sendToNamespace('default', {
            type: 'ready',
            sessionId: 's1',
            title: 'HAPI',
            body: 'Ready for input',
            contractVersion: '1'
        })

        const plaintext = decryptEnvelope(key, transport.requests[0].envelope)
        expect(plaintext).toBe('{"body":"Ready for input","contractVersion":"1","sessionId":"s1","title":"HAPI","type":"ready"}')
    })
})

describe('IosPushService.sendToNamespace with Access-bound devices', () => {
    /** Third constructor argument pins the allowlist (the live source reads the configuration singleton). */
    function makeBoundService(store: Store, users: Record<string, string> | null): IosPushService {
        return new IosPushService(makeTransport(() => 'sent'), store, () => users)
    }

    it('delivers an Access-bound device while its email maps to the namespace', async () => {
        const store = new Store(':memory:')
        store.fcm.upsertDevice('default', {
            token: 'tok-1', platform: 'ios', deviceId: 'iphone-1',
            pushKey: randomBytes(32).toString('base64'),
            cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })
        expect(store.fcm.getDevicesByNamespace('default', ['ios'])[0]).toMatchObject({
            token: 'tok-1', cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })

        const service = makeBoundService(store, { 'alice@example.com': 'default' })
        const result = await service.sendToNamespace('default', makePayload())

        expect(result).toEqual({ sent: 1, failed: 0, invalidTokens: [] })
        expect(store.fcm.getDevicesByNamespace('default', ['ios'])).toHaveLength(1)
        store.close()
    })

    it('stops delivering and deletes an Access-bound device after its email leaves the allowlist', async () => {
        const store = new Store(':memory:')
        store.fcm.upsertDevice('default', {
            token: 'tok-revoked', platform: 'ios', deviceId: 'iphone-1',
            pushKey: randomBytes(32).toString('base64'),
            cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })
        const transport = makeTransport(() => 'sent')

        const service = new IosPushService(transport, store, () => ({}))
        const result = await service.sendToNamespace('default', makePayload())

        expect(result).toEqual({ sent: 0, failed: 0, invalidTokens: [] })
        expect(transport.requests).toHaveLength(0)
        expect(store.fcm.getDevicesByNamespace('default', ['ios'])).toHaveLength(0)
        store.close()
    })
})

describe('buildCollapseId', () => {
    it('joins type and sessionId', () => {
        expect(buildCollapseId('ready', 's1')).toBe('ready-s1')
    })

    it('prefers an explicit tag so model-error events do not collapse', () => {
        expect(buildCollapseId('model-error', 's1', 'model-error-s1-evt-2')).toBe('model-error-s1-evt-2')
    })

    it('truncates to 64 bytes', () => {
        const longSession = 'x'.repeat(100)
        const collapseId = buildCollapseId('permission-request', longSession)
        expect(Buffer.byteLength(collapseId, 'utf8')).toBe(64)
        expect(collapseId.startsWith('permission-request-xxx')).toBe(true)
    })

    it('truncates on a UTF-8 character boundary', () => {
        // Each CJK char is 3 bytes; 64 is not a multiple of 3 after the
        // ASCII prefix, so naive byte slicing would split a character.
        const collapseId = buildCollapseId('ready', '会'.repeat(40))
        expect(Buffer.byteLength(collapseId, 'utf8')).toBeLessThanOrEqual(64)
        // Re-encoding must be lossless (no replacement chars).
        expect(Buffer.from(collapseId, 'utf8').toString('utf8')).toBe(collapseId)
        expect(collapseId.includes('�')).toBe(false)
    })
})

describe('IosPushService.isHealthy (rolling outcome window)', () => {
    it('starts UNHEALTHY with an empty outcome buffer (positive evidence required)', () => {
        const store = new Store(':memory:')
        const service = new IosPushService(makeTransport(() => 'sent'), store)
        expect(service.isHealthy()).toBe(false)
    })

    it('flips to healthy after the first successful send', async () => {
        const store = new Store(':memory:')
        registerIosDevice(store, 'default', 'tok-1', 'iphone-1')
        const service = new IosPushService(makeTransport(() => 'sent'), store)
        expect(service.isHealthy()).toBe(false)
        await service.sendToNamespace('default', makePayload())
        expect(service.isHealthy()).toBe(true)
    })

    it('stays unhealthy across failures with no successes (broken transport cold start)', async () => {
        const store = new Store(':memory:')
        registerIosDevice(store, 'default', 'tok-1', 'iphone-1')
        const service = new IosPushService(makeTransport(() => 'failed'), store)
        for (let i = 0; i < 5; i += 1) {
            await service.sendToNamespace('default', makePayload())
            expect(service.isHealthy()).toBe(false)
        }
    })

    it('flips back to unhealthy when failures stack past threshold after prior successes', async () => {
        const store = new Store(':memory:')
        registerIosDevice(store, 'default', 'tok-1', 'iphone-1')
        let callCount = 0
        const service = new IosPushService(makeTransport(() => {
            callCount += 1
            return callCount <= 3 ? 'sent' : 'failed'
        }), store)

        for (let i = 0; i < 3; i += 1) await service.sendToNamespace('default', makePayload())
        expect(service.isHealthy()).toBe(true)

        for (let i = 0; i < 4; i += 1) await service.sendToNamespace('default', makePayload())
        expect(service.isHealthy()).toBe(true)

        await service.sendToNamespace('default', makePayload())
        expect(service.isHealthy()).toBe(false)
    })

    it('does not count invalid-token outcomes against health', async () => {
        const store = new Store(':memory:')
        registerIosDevice(store, 'default', 'good-token', 'iphone-good')
        registerIosDevice(store, 'default', 'dead-token', 'iphone-dead')
        const service = new IosPushService(makeTransport((request) =>
            request.token === 'good-token' ? 'sent' : 'invalid'
        ), store)

        await service.sendToNamespace('default', makePayload())
        expect(service.isHealthy()).toBe(true)
    })

    it('filters devices per event preference and includes hubId in encrypted payload', async () => {
        const store = new Store(':memory:')
        const keyAll = randomBytes(32)
        const keyCriticalOnly = randomBytes(32)
        store.fcm.upsertDevice('default', {
            token: 'tok-all',
            platform: 'ios',
            deviceId: 'iphone-all',
            pushKey: keyAll.toString('base64')
        })
        store.fcm.upsertDevice('default', {
            token: 'tok-critical',
            platform: 'ios',
            deviceId: 'iphone-critical',
            pushKey: keyCriticalOnly.toString('base64'),
            preferences: { ready: false, permissionRequest: true, inputRequest: false, modelError: true }
        })
        const transport = makeTransport(() => 'sent')
        const service = new IosPushService(transport, store)

        const readyResult = await service.sendToNamespace('default', makePayload({ type: 'ready', hubId: 'hub-42' }))
        expect(readyResult).toEqual({ sent: 1, failed: 0, invalidTokens: [] })
        expect(transport.requests.map((r) => r.token)).toEqual(['tok-all'])
        expect(JSON.parse(decryptEnvelope(keyAll, transport.requests[0].envelope))).toMatchObject({
            type: 'ready',
            hubId: 'hub-42'
        })

        transport.requests.length = 0
        const permResult = await service.sendToNamespace('default', makePayload({
            type: 'permission-request',
            requestId: 'req-1',
            hubId: 'hub-42'
        }))
        expect(permResult).toEqual({ sent: 2, failed: 0, invalidTokens: [] })
        expect(transport.requests.map((r) => r.token).sort()).toEqual(['tok-all', 'tok-critical'])

        transport.requests.length = 0
        const inputResult = await service.sendToNamespace('default', makePayload({ type: 'input-request', hubId: 'hub-42' }))
        expect(inputResult).toEqual({ sent: 1, failed: 0, invalidTokens: [] })
        expect(transport.requests.map((r) => r.token)).toEqual(['tok-all'])
    })
})
