import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { Store } from '../store'
import { FcmService, type FcmSendPayload } from './fcmService'
import type { ServiceAccount } from './fcmAuth'

type FakeStore = {
    fcm: {
        getDevicesByNamespace: ReturnType<typeof mock>
        removeDeviceByToken: ReturnType<typeof mock>
    }
}

const TEST_ACCOUNT: ServiceAccount = { client_email: 'x', private_key: 'y' }

/** Build a service with an injected token getter — no process-wide module mock. */
function makeService(store: FakeStore): FcmService {
    return new FcmService(
        'proj-id',
        TEST_ACCOUNT,
        store as never,
        async () => 'test-access-token'
    )
}

function makeStore(devices: Array<{
    token: string
    platform: 'phone' | 'wear'
    deviceId: string
    namespace: string
    preferences?: { ready: boolean; permissionRequest: boolean; inputRequest: boolean; modelError: boolean } | null
}>): FakeStore {
    return {
        fcm: {
            getDevicesByNamespace: mock((ns: string) =>
                devices
                    .filter(d => d.namespace === ns)
                    .map(d => ({
                        id: 0,
                        namespace: d.namespace,
                        token: d.token,
                        platform: d.platform,
                        deviceId: d.deviceId,
                        preferences: d.preferences ?? null,
                        createdAt: 0,
                        updatedAt: 0
                    }))
            ),
            removeDeviceByToken: mock(() => {})
        }
    }
}

function makePayload(overrides: Partial<FcmSendPayload['data']> = {}): FcmSendPayload {
    return {
        title: 'T',
        body: 'B',
        data: {
            type: 'ready',
            sessionId: 'sess-1',
            sessionName: 'Demo',
            url: 'https://hapi.example.com/sessions/sess-1',
            title: 'T',
            body: 'B',
            contractVersion: '1',
            ...overrides
        }
    }
}

describe('FcmService.sendToNamespace', () => {
    let originalFetch: typeof globalThis.fetch
    beforeEach(() => {
        originalFetch = globalThis.fetch
    })
    afterEach(() => {
        globalThis.fetch = originalFetch
    })


    it('serializes payload.tag onto message.data.tag in the HTTP body', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'tok-1', platform: 'phone', deviceId: 'p1' }
        ])
        let requestBody: unknown = null
        globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
            requestBody = JSON.parse(String(init?.body ?? '{}'))
            return new Response('{}', { status: 200 })
        }) as unknown as typeof fetch

        const svc = makeService(store)
        await svc.sendToNamespace('default', {
            ...makePayload({ type: 'model-error', severity: 'error' }),
            tag: 'model-error-sess-1-1710000000000'
        })

        const message = (requestBody as { message?: { data?: Record<string, string> } }).message
        expect(message?.data?.tag).toBe('model-error-sess-1-1710000000000')
    })

    it('removes the device row when FCM returns 404 UNREGISTERED (token rotated)', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'rotated-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('{"error":{"status":"UNREGISTERED"}}', { status: 404 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.sent).toBe(0)
        expect(result.failed).toBe(1)
        expect(result.invalidTokens).toEqual(['rotated-token'])
        expect(store.fcm.removeDeviceByToken).toHaveBeenCalledWith('default', 'rotated-token')
    })

    it('keeps the device row on generic 404 NOT_FOUND (bad project/resource config)', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'live-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('{"error":{"status":"NOT_FOUND","message":"Requested entity was not found."}}', { status: 404 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.failed).toBe(1)
        expect(result.invalidTokens).toEqual([])
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('removes the device row on canonical 404 NOT_FOUND + FcmError UNREGISTERED', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'dead-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response(JSON.stringify({
                error: {
                    status: 'NOT_FOUND',
                    details: [{
                        '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                        errorCode: 'UNREGISTERED'
                    }]
                }
            }), { status: 404 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.invalidTokens).toEqual(['dead-token'])
        expect(store.fcm.removeDeviceByToken).toHaveBeenCalledWith('default', 'dead-token')
    })

    it('keeps the device row on 400 INVALID_ARGUMENT without token field violation', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'live-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response(JSON.stringify({
                error: {
                    status: 'INVALID_ARGUMENT',
                    details: [{
                        fieldViolations: [{ field: 'message.data.body', description: 'too long' }]
                    }]
                }
            }), { status: 400 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.failed).toBe(1)
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('keeps the device row on transient 429 (rate limit) - regression for HAPI Bot finding', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'rate-limited-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('{"error":{"status":"RESOURCE_EXHAUSTED"}}', { status: 429 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.sent).toBe(0)
        expect(result.failed).toBe(1)
        expect(result.invalidTokens).toEqual([])
        // Critical: must NOT remove the device on a transient failure.
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('keeps the device row on transient 503 (server error)', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'live-token', platform: 'wear', deviceId: 'w1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('Service Unavailable', { status: 503 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.failed).toBe(1)
        expect(result.invalidTokens).toEqual([])
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('keeps the device row on 401 auth glitch (our problem, not the device\'s)', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'live-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('{"error":{"status":"UNAUTHENTICATED"}}', { status: 401 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.failed).toBe(1)
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('keeps the device row when fetch itself throws (network error)', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'live-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () => {
            throw new Error('ECONNREFUSED')
        }) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.failed).toBe(1)
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('treats timed-out FCM send as transient failure', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'live-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async (_url, init) => {
            expect(init?.signal).toBeDefined()
            throw new DOMException('The operation was aborted.', 'AbortError')
        }) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.failed).toBe(1)
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('counts a 200 response as sent', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'live-token', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('{"name":"projects/proj-id/messages/0:1234567890"}', { status: 200 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.sent).toBe(1)
        expect(result.failed).toBe(0)
        expect(store.fcm.removeDeviceByToken).not.toHaveBeenCalled()
    })

    it('mixed batch: removes invalid token, keeps device with transient failure, counts good send', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'good-token', platform: 'phone', deviceId: 'p1' },
            { namespace: 'default', token: 'rotated-token', platform: 'phone', deviceId: 'p2' },
            { namespace: 'default', token: 'rate-limited-token', platform: 'wear', deviceId: 'w1' }
        ])

        const responseFor: Record<string, () => Response> = {
            'good-token': () => new Response('{"name":"ok"}', { status: 200 }),
            'rotated-token': () => new Response('{"error":{"status":"UNREGISTERED"}}', { status: 404 }),
            'rate-limited-token': () => new Response('{"error":{"status":"RESOURCE_EXHAUSTED"}}', { status: 429 })
        }
        globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
            const body = JSON.parse((init?.body as string) ?? '{}') as { message?: { token?: string } }
            const token = body.message?.token ?? ''
            const fn = responseFor[token]
            return fn ? fn() : new Response('unknown', { status: 500 })
        }) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result.sent).toBe(1)
        expect(result.failed).toBe(2)
        expect(result.invalidTokens).toEqual(['rotated-token'])
        // Only the truly-rotated token gets unregistered. The rate-limited
        // device must survive to be retried on the next notification.
        expect(store.fcm.removeDeviceByToken).toHaveBeenCalledTimes(1)
        expect(store.fcm.removeDeviceByToken).toHaveBeenCalledWith('default', 'rotated-token')
    })

    it('returns zero counts when namespace has no devices', async () => {
        const store = makeStore([])
        globalThis.fetch = mock(async () => new Response('should-not-be-called', { status: 200 })) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('empty-ns', makePayload())

        expect(result).toEqual({ sent: 0, failed: 0, invalidTokens: [] })
        expect(globalThis.fetch).not.toHaveBeenCalled()
    })
})

describe('FcmService.sendToNamespace with Access-bound devices', () => {
    let originalFetch: typeof globalThis.fetch
    beforeEach(() => {
        originalFetch = globalThis.fetch
    })
    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    /** Real store so the Access binding on the row itself is part of the test. */
    function makeBoundService(store: Store, users: Record<string, string> | null): FcmService {
        return new FcmService(
            'proj-id',
            TEST_ACCOUNT,
            store,
            async () => 'test-access-token',
            () => users
        )
    }

    it('delivers an Access-bound device while its email maps to the namespace', async () => {
        const store = new Store(':memory:')
        store.fcm.upsertDevice('default', {
            token: 'tok-1', platform: 'phone', deviceId: 'p1',
            cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })
        expect(store.fcm.getDevicesByNamespace('default', ['phone'])[0]).toMatchObject({
            token: 'tok-1', cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })
        globalThis.fetch = mock(async () => new Response('{"name":"ok"}', { status: 200 })) as unknown as typeof fetch

        const svc = makeBoundService(store, { 'alice@example.com': 'default' })
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result).toEqual({ sent: 1, failed: 0, invalidTokens: [] })
        expect(store.fcm.getDevicesByNamespace('default', ['phone'])).toHaveLength(1)
        store.close()
    })

    it('honors an Access-bound device preference but still prunes it after allowlist removal', async () => {
        const store = new Store(':memory:')
        store.fcm.upsertDevice('default', {
            token: 'tok-revoked', platform: 'phone', deviceId: 'p1',
            preferences: { ready: false },
            cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })
        const fetchMock = mock(async () => new Response('{"name":"ok"}', { status: 200 }))
        globalThis.fetch = fetchMock as unknown as typeof fetch

        const users: Record<string, string> = { 'alice@example.com': 'default' }
        const svc = makeBoundService(store, users)
        expect(await svc.sendToNamespace('default', makePayload())).toEqual({ sent: 0, failed: 0, invalidTokens: [] })
        expect(store.fcm.getDevicesByNamespace('default', ['phone'])).toHaveLength(1)
        expect((await svc.sendToNamespace('default', makePayload({ type: 'permission-request' }))).sent).toBe(1)

        delete users['alice@example.com']
        expect(await svc.sendToNamespace('default', makePayload())).toEqual({ sent: 0, failed: 0, invalidTokens: [] })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(store.fcm.getDevicesByNamespace('default', ['phone'])).toHaveLength(0)
        store.close()
    })

    it('stops delivering and deletes an Access-bound device after its email remaps to another namespace', async () => {
        const store = new Store(':memory:')
        store.fcm.upsertDevice('default', {
            token: 'tok-remapped', platform: 'wear', deviceId: 'w1',
            cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })
        globalThis.fetch = mock(async () => new Response('should-not-be-called', { status: 200 })) as unknown as typeof fetch

        const svc = makeBoundService(store, { 'alice@example.com': 'work' })
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result).toEqual({ sent: 0, failed: 0, invalidTokens: [] })
        expect(store.fcm.getDevicesByNamespace('default', ['phone', 'wear'])).toHaveLength(0)
        store.close()
    })

    it('keeps token-enrolled devices delivering regardless of the allowlist', async () => {
        const store = new Store(':memory:')
        store.fcm.upsertDevice('default', { token: 'tok-plain', platform: 'phone', deviceId: 'p1' })
        expect(store.fcm.getDevicesByNamespace('default', ['phone'])[0]).toMatchObject({
            token: 'tok-plain', cfAccessEmail: null, cfAccessSub: null
        })
        globalThis.fetch = mock(async () => new Response('{"name":"ok"}', { status: 200 })) as unknown as typeof fetch

        const svc = makeBoundService(store, {})
        const result = await svc.sendToNamespace('default', makePayload())

        expect(result).toEqual({ sent: 1, failed: 0, invalidTokens: [] })
        expect(store.fcm.getDevicesByNamespace('default', ['phone'])).toHaveLength(1)
        store.close()
    })

    it.each([
        { token: 'tok-plain', pushKey: undefined, sent: 1 },
        { token: 'tok-rotated', pushKey: undefined, sent: 0 },
        { token: 'tok-plain', pushKey: 'rotated-key', sent: 0 }
    ])('preserves token authorization after Access re-registration only for unchanged credentials ($token, $pushKey)', async ({ token, pushKey, sent }) => {
        const store = new Store(':memory:')
        const device = { platform: 'phone' as const, deviceId: 'p1' }
        store.fcm.upsertDevice('default', { ...device, token: 'tok-plain' })
        store.fcm.upsertDevice('default', {
            ...device, token, pushKey,
            cfAccessEmail: 'alice@example.com', cfAccessSub: 'subject-1'
        })
        globalThis.fetch = mock(async () => new Response('{"name":"ok"}', { status: 200 })) as unknown as typeof fetch

        const allowedUsers: Record<string, string> = { 'alice@example.com': 'default' }
        const service = makeBoundService(store, allowedUsers)
        delete allowedUsers['alice@example.com']
        expect(await service.sendToNamespace('default', makePayload())).toEqual({ sent, failed: 0, invalidTokens: [] })
        expect(store.fcm.getDevicesByNamespace('default', ['phone'])).toHaveLength(sent)
        store.close()
    })
})

describe('FcmService.isHealthy (rolling outcome window)', () => {
    let originalFetch: typeof globalThis.fetch
    beforeEach(() => {
        originalFetch = globalThis.fetch
    })
    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('starts UNHEALTHY with an empty outcome buffer (no positive evidence yet)', () => {
        // Cold-start invariant (HAPI Bot Major fix on PR #803): the gate
        // requires at least one observed success before suppressing
        // web-push. Otherwise a hub started with broken FCM credentials
        // silently drops the first N notifications while waiting for the
        // failure threshold to trip.
        const store = makeStore([])
        const svc = makeService(store)
        expect(svc.isHealthy()).toBe(false)
    })

    it('flips to healthy after the first successful send', async () => {
        const store = makeStore([
            { namespace: 'default', token: 't1', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('{"name":"ok"}', { status: 200 })
        ) as unknown as typeof fetch

        const svc = makeService(store)
        expect(svc.isHealthy()).toBe(false)
        await svc.sendToNamespace('default', makePayload())
        expect(svc.isHealthy()).toBe(true)
    })

    it('stays unhealthy across a run of failures with no successes (broken-FCM cold start)', async () => {
        const store = makeStore([
            { namespace: 'default', token: 't1', platform: 'phone', deviceId: 'p1' }
        ])
        globalThis.fetch = mock(async () =>
            new Response('Service Unavailable', { status: 503 })
        ) as unknown as typeof fetch

        const svc = makeService(store)

        // Without any prior success the gate must stay unhealthy regardless
        // of where we are in the failure-threshold count. This is the exact
        // silent-blackhole window the bot flagged.
        for (let i = 0; i < 5; i += 1) {
            await svc.sendToNamespace('default', makePayload())
            expect(svc.isHealthy()).toBe(false)
        }
    })

    it('flips back to unhealthy when failures stack past threshold after prior successes', async () => {
        const store = makeStore([
            { namespace: 'default', token: 't1', platform: 'phone', deviceId: 'p1' }
        ])
        let callCount = 0
        globalThis.fetch = mock(async () => {
            callCount += 1
            // First 3 succeed, then 503s
            if (callCount <= 3) return new Response('{"name":"ok"}', { status: 200 })
            return new Response('Service Unavailable', { status: 503 })
        }) as unknown as typeof fetch

        const svc = makeService(store)

        // 3 successes establish health
        for (let i = 0; i < 3; i += 1) await svc.sendToNamespace('default', makePayload())
        expect(svc.isHealthy()).toBe(true)

        // 4 failures: window is [S,S,S,F,F,F,F] - 4 < 5 -> still healthy
        for (let i = 0; i < 4; i += 1) await svc.sendToNamespace('default', makePayload())
        expect(svc.isHealthy()).toBe(true)

        // 5th failure: [S,S,S,F,F,F,F,F] - 5 >= 5 -> unhealthy
        await svc.sendToNamespace('default', makePayload())
        expect(svc.isHealthy()).toBe(false)
    })

    it('recovers to healthy as recent successes age out the failure tail', async () => {
        const store = makeStore([
            { namespace: 'default', token: 't1', platform: 'phone', deviceId: 'p1' }
        ])
        let callCount = 0
        globalThis.fetch = mock(async () => {
            callCount += 1
            // First 5 calls fail (503), rest succeed
            if (callCount <= 5) {
                return new Response('Service Unavailable', { status: 503 })
            }
            return new Response('{"name":"ok"}', { status: 200 })
        }) as unknown as typeof fetch

        const svc = makeService(store)

        for (let i = 0; i < 5; i += 1) {
            await svc.sendToNamespace('default', makePayload())
        }
        expect(svc.isHealthy()).toBe(false)

        // 4 successes after 5 failures: window is [F,F,F,F,F,S,S,S,S] -> trim
        // to last 8: [F,F,F,F,S,S,S,S] -> 4 failures, threshold 5 -> healthy.
        for (let i = 0; i < 4; i += 1) {
            await svc.sendToNamespace('default', makePayload())
        }
        expect(svc.isHealthy()).toBe(true)
    })

    it('does NOT count invalid-token responses against health (per-device fact, not pipeline failure)', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'good', platform: 'phone', deviceId: 'p1' },
            { namespace: 'default', token: 'rotated', platform: 'phone', deviceId: 'p2' }
        ])
        globalThis.fetch = mock(async (url: unknown, init?: unknown) => {
            // Different responses per device token. We use the request
            // body to discriminate - both calls go to the same URL.
            const body = JSON.parse(((init as { body?: string })?.body) ?? '{}')
            const token = body?.message?.token
            if (token === 'good') return new Response('{"name":"ok"}', { status: 200 })
            return new Response('{"error":{"status":"UNREGISTERED"}}', { status: 404 })
        }) as unknown as typeof fetch

        const svc = makeService(store)

        // First send produces 1 sent + 1 invalid. After this the rotated
        // token is removed from the store, leaving only the good one.
        await svc.sendToNamespace('default', makePayload())
        expect(svc.isHealthy()).toBe(true)

        // Subsequent successful sends do not record additional outcomes
        // for the (now-pruned) invalid token. Health stays true.
        for (let i = 0; i < 10; i += 1) {
            await svc.sendToNamespace('default', makePayload())
        }
        expect(svc.isHealthy()).toBe(true)
    })

    it('counts fetch-throw (network error) as a health failure', async () => {
        const store = makeStore([
            { namespace: 'default', token: 't1', platform: 'phone', deviceId: 'p1' }
        ])
        let callCount = 0
        globalThis.fetch = mock(async () => {
            callCount += 1
            // First few succeed (establish health), rest throw network error
            if (callCount <= 3) return new Response('{"name":"ok"}', { status: 200 })
            throw new Error('ECONNREFUSED')
        }) as unknown as typeof fetch

        const svc = makeService(store)

        // Establish health with 3 successes
        for (let i = 0; i < 3; i += 1) await svc.sendToNamespace('default', makePayload())
        expect(svc.isHealthy()).toBe(true)

        // 5 network errors stack past threshold and flip health
        for (let i = 0; i < 5; i += 1) await svc.sendToNamespace('default', makePayload())
        expect(svc.isHealthy()).toBe(false)
    })

    it('filters devices by per-device preferences and forwards hubId in message.data', async () => {
        const store = makeStore([
            { namespace: 'default', token: 'tok-enabled', platform: 'phone', deviceId: 'p1', preferences: null },
            {
                namespace: 'default',
                token: 'tok-muted',
                platform: 'phone',
                deviceId: 'p2',
                preferences: { ready: false, permissionRequest: true, inputRequest: true, modelError: true }
            }
        ])
        const sentBodies: Array<{ message?: { token?: string; data?: Record<string, string> } }> = []
        globalThis.fetch = mock(async (_url: string, init?: RequestInit) => {
            sentBodies.push(JSON.parse(String(init?.body ?? '{}')))
            return new Response('{}', { status: 200 })
        }) as unknown as typeof fetch

        const svc = makeService(store)
        const result = await svc.sendToNamespace('default', makePayload({ type: 'ready', hubId: 'hub-fcm-7' }))

        expect(result).toEqual({ sent: 1, failed: 0, invalidTokens: [] })
        expect(sentBodies).toHaveLength(1)
        expect(sentBodies[0].message?.token).toBe('tok-enabled')
        expect(sentBodies[0].message?.data?.hubId).toBe('hub-fcm-7')
    })
})
