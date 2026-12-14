// @vitest-environment-options { "url": "http://hub.test/" }
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('workbox-precaching', () => ({
    precacheAndRoute: vi.fn()
}))

vi.mock('workbox-expiration', () => ({
    ExpirationPlugin: class MockExpirationPlugin {
        async deleteCacheAndMetadata(): Promise<void> {}
    }
}))

function fakeJwt(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    })
}

class MemoryCache implements Cache {
    private readonly entries = new Map<string, Response>()

    private normalizeKey(request: RequestInfo | URL): string {
        const url = typeof request === 'string'
            ? request
            : request instanceof URL
                ? request.href
                : request.url
        const parsed = new URL(url, 'http://hub.test/')
        parsed.hash = ''
        return parsed.href
    }

    async match(request: RequestInfo | URL): Promise<Response | undefined> {
        const hit = this.entries.get(this.normalizeKey(request))
        return hit ? hit.clone() : undefined
    }

    async matchAll(request?: RequestInfo | URL): Promise<readonly Response[]> {
        if (!request) {
            return Array.from(this.entries.values(), (response) => response.clone())
        }
        const hit = await this.match(request)
        return hit ? [hit] : []
    }

    async add(): Promise<void> {
        throw new Error('Not implemented')
    }

    async addAll(): Promise<void> {
        throw new Error('Not implemented')
    }

    async put(request: RequestInfo | URL, response: Response): Promise<void> {
        this.entries.set(this.normalizeKey(request), response.clone())
    }

    async delete(request: RequestInfo | URL): Promise<boolean> {
        return this.entries.delete(this.normalizeKey(request))
    }

    async keys(): Promise<readonly Request[]> {
        return Array.from(this.entries.keys(), (url) => new Request(url))
    }
}

class MemoryCacheStorage implements CacheStorage {
    private readonly store = new Map<string, MemoryCache>()

    async open(cacheName: string): Promise<Cache> {
        let cache = this.store.get(cacheName)
        if (!cache) {
            cache = new MemoryCache()
            this.store.set(cacheName, cache)
        }
        return cache
    }

    async match(request: RequestInfo | URL, options?: MultiCacheQueryOptions): Promise<Response | undefined> {
        if (options?.cacheName) {
            const cache = this.store.get(options.cacheName)
            return cache ? await cache.match(request) : undefined
        }
        for (const cache of this.store.values()) {
            const hit = await cache.match(request)
            if (hit) return hit
        }
        return undefined
    }

    async has(cacheName: string): Promise<boolean> {
        return this.store.has(cacheName)
    }

    async delete(cacheName: string): Promise<boolean> {
        return this.store.delete(cacheName)
    }

    async keys(): Promise<string[]> {
        return Array.from(this.store.keys())
    }
}

class MockExtendableEvent extends Event {
    readonly waitUntilPromises: Array<Promise<unknown>> = []

    waitUntil(promise: Promise<unknown>): void {
        this.waitUntilPromises.push(Promise.resolve(promise))
    }

    async drain(): Promise<void> {
        while (this.waitUntilPromises.length > 0) {
            const batch = this.waitUntilPromises.splice(0)
            await Promise.allSettled(batch)
        }
    }
}

class MockFetchEvent extends MockExtendableEvent {
    readonly request: Request
    responsePromise: Promise<Response> | null = null

    constructor(request: Request) {
        super('fetch')
        this.request = request
    }

    respondWith(response: Response | Promise<Response>): void {
        this.responsePromise = Promise.resolve(response)
    }
}

/**
 * Minimal in-memory IndexedDB factory covering only the surface the
 * push-audience store uses (open/upgrade, transaction, get/put/delete).
 * Data lives outside the SW module graph, so re-importing the worker with
 * the same factory simulates a worker restart with persisted state.
 * `control.failPut` makes every put reject its transaction, simulating a
 * failed audience write against a live IndexedDB.
 */
function createFakeIndexedDB(control: { failPut?: boolean; failRead?: boolean } = {}): unknown {
    const databases = new Map<string, Map<string, unknown>>()
    return {
        open(name: string): Record<string, unknown> {
            const request: Record<string, any> = { result: null }
            setTimeout(() => {
                const isNew = !databases.has(name)
                const records = databases.get(name) ?? new Map<string, unknown>()
                databases.set(name, records)
                request.result = {
                    objectStoreNames: { contains: (storeName: string) => !isNew && storeName === 'audience' },
                    createObjectStore: () => {},
                    close: () => {},
                    transaction: (_storeName: string, mode?: string) => {
                        const transaction: Record<string, any> = {}
                        let settled = false
                        let pending = 0
                        const finish = (handler: 'oncomplete' | 'onerror'): void => {
                            if (settled) return
                            settled = true
                            transaction[handler]?.()
                        }
                        const doneRequest = () => {
                            pending -= 1
                            if (pending === 0) finish('oncomplete')
                        }
                        transaction.objectStore = () => ({
                            get: (key: string) => {
                                pending += 1
                                const getRequest: Record<string, any> = { result: records.get(key) }
                                setTimeout(() => {
                                    if (control.failRead && mode === 'readonly') {
                                        transaction.error = new Error('push-audience read failed')
                                        finish('onerror')
                                        return
                                    }
                                    getRequest.onsuccess?.()
                                    doneRequest()
                                }, 0)
                                return getRequest
                            },
                            put: (value: unknown, key: string) => {
                                pending += 1
                                const putRequest: Record<string, any> = { result: key }
                                setTimeout(() => {
                                    if (control.failPut) {
                                        transaction.error = new Error('push-audience write failed')
                                        finish('onerror')
                                        return
                                    }
                                    records.set(key, value)
                                    putRequest.onsuccess?.()
                                    doneRequest()
                                }, 0)
                                return putRequest
                            },
                            delete: (key: string) => {
                                pending += 1
                                const deleteRequest: Record<string, any> = { result: undefined }
                                setTimeout(() => {
                                    records.delete(key)
                                    deleteRequest.onsuccess?.()
                                    doneRequest()
                                }, 0)
                                return deleteRequest
                            }
                        })
                        return transaction
                    }
                }
                if (isNew) request.onupgradeneeded?.()
                request.onsuccess?.()
            }, 0)
            return request
        }
    }
}

type MockShownNotification = {
    title: string
    data: unknown
    close: ReturnType<typeof vi.fn>
}

type SwHarness = {
    caches: MemoryCacheStorage
    showNotification: ReturnType<typeof vi.fn>
    activeNotifications: MockShownNotification[]
    dispatchFetch: (request: Request) => Promise<Response>
    dispatchMessage: (data: unknown, ports?: Pick<MessagePort, 'postMessage'>[]) => Promise<void>
    dispatchPush: (payload: unknown) => Promise<void>
}

async function createSwHarness(): Promise<SwHarness> {
    vi.resetModules()
    const caches = new MemoryCacheStorage()
    const listeners = new Map<string, Array<(event: Event) => void>>()

    const addEventListener = vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
        const fn = typeof listener === 'function' ? listener : listener.handleEvent.bind(listener)
        const existing = listeners.get(type) ?? []
        existing.push(fn)
        listeners.set(type, existing)
    })

    vi.stubGlobal('ExtendableEvent', MockExtendableEvent)
    vi.stubGlobal('FetchEvent', MockFetchEvent)
    vi.stubGlobal('caches', caches)
    vi.stubGlobal('__WB_MANIFEST', [])
    vi.stubGlobal('addEventListener', addEventListener)
    vi.stubGlobal('skipWaiting', vi.fn())
    vi.stubGlobal('clients', { claim: vi.fn(async () => {}) })
    const activeNotifications: MockShownNotification[] = []
    const showNotification = vi.fn(async (title: string, options?: { data?: unknown }) => {
        const entry: MockShownNotification = {
            title,
            data: options?.data,
            close: vi.fn(() => {
                const index = activeNotifications.indexOf(entry)
                if (index >= 0) activeNotifications.splice(index, 1)
            }),
        }
        activeNotifications.push(entry)
    })
    const getNotifications = vi.fn(async () => [...activeNotifications])
    vi.stubGlobal('registration', { scope: 'http://hub.test/', showNotification, getNotifications })

    await import('./sw')

    const dispatchFetch = async (request: Request): Promise<Response> => {
        const event = new MockFetchEvent(request)
        for (const listener of listeners.get('fetch') ?? []) {
            listener(event)
            if (event.responsePromise) break
        }
        if (!event.responsePromise) {
            throw new Error(`Service worker did not handle fetch for ${request.url}`)
        }
        try {
            return await event.responsePromise
        } finally {
            await event.drain()
        }
    }

    const dispatchMessage = async (data: unknown, ports: Pick<MessagePort, 'postMessage'>[] = []): Promise<void> => {
        const event = new MockExtendableEvent('message') as MockExtendableEvent & { data: unknown; ports: typeof ports }
        event.data = data
        event.ports = ports
        for (const listener of listeners.get('message') ?? []) {
            listener(event)
        }
        await event.drain()
    }

    const dispatchPush = async (payload: unknown): Promise<void> => {
        const event = new MockExtendableEvent('push') as MockExtendableEvent & { data: { json: () => unknown } }
        event.data = { json: () => payload }
        for (const listener of listeners.get('push') ?? []) {
            listener(event)
        }
        await event.drain()
    }

    return { caches, showNotification, activeNotifications, dispatchFetch, dispatchMessage, dispatchPush }
}

describe('Service Worker API cache isolation across Access identity switches', () => {
    it('acknowledges partitioning and leaves bypass requests to the network', async () => {
        const sw = await createSwHarness()
        const postMessage = vi.fn()
        await sw.dispatchMessage({ type: 'HAPI_PARTITIONED_API_CACHE_V1' }, [{ postMessage }])
        expect(postMessage).toHaveBeenCalledWith('HAPI_PARTITIONED_API_CACHE_V1')

        const url = 'http://hub.test/api/sessions?__hapi_sw_bypass=nonce'
        await expect(sw.dispatchFetch(new Request(url))).rejects.toThrow(`did not handle fetch for ${url}`)
    })

    const exp = Math.floor(Date.now() / 1000) + 3600
    const aliceJwt1 = fakeJwt({
        uid: 1,
        ns: 'default',
        authMethod: 'cloudflareAccess',
        cfAccessSub: 'alice-sub',
        cfAccessEmail: 'alice@example.com',
        exp
    })
    const aliceJwt2 = fakeJwt({
        uid: 1,
        ns: 'default',
        authMethod: 'cloudflareAccess',
        cfAccessSub: 'alice-sub',
        cfAccessEmail: 'alice@example.com',
        exp: exp + 600
    })
    const aliceWorkJwt = fakeJwt({
        uid: 1,
        ns: 'work',
        authMethod: 'cloudflareAccess',
        cfAccessSub: 'alice-sub',
        cfAccessEmail: 'alice@example.com',
        exp
    })
    const bobJwt = fakeJwt({
        uid: 1,
        ns: 'work',
        authMethod: 'cloudflareAccess',
        cfAccessSub: 'bob-sub',
        cfAccessEmail: 'bob@example.com',
        exp
    })
    const carolJwt = fakeJwt({
        uid: 1,
        ns: 'work',
        authMethod: 'cloudflareAccess',
        cfAccessSub: 'carol-sub',
        cfAccessEmail: 'carol@example.com',
        exp
    })

    beforeEach(() => {
        vi.useRealTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it('never serves Alice cached /api/sessions, /api/sessions/:id, or /api/machines to Bob when Bob request fails', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            if (url.endsWith('/api/sessions')) {
                return jsonResponse({ sessions: [{ id: 'alice-session', namespace: 'default' }] })
            }
            if (url.endsWith('/api/sessions/shared-id')) {
                return jsonResponse({ session: { id: 'shared-id', owner: 'alice' } })
            }
            if (url.endsWith('/api/machines')) {
                return jsonResponse({ machines: [{ id: 'alice-machine' }] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        })
        vi.stubGlobal('fetch', fetchMock)

        const sw = await createSwHarness()

        // Alice caches all three authenticated API endpoints.
        for (const path of ['/api/sessions', '/api/sessions/shared-id', '/api/machines']) {
            const res = await sw.dispatchFetch(new Request(`http://hub.test${path}`, {
                headers: { authorization: `Bearer ${aliceJwt1}` }
            }))
            expect(res.status).toBe(200)
        }

        // Identity switches to Bob in the 'work' namespace; Bob's network requests fail.
        fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

        for (const path of ['/api/sessions', '/api/sessions/shared-id', '/api/machines']) {
            await expect(sw.dispatchFetch(new Request(`http://hub.test${path}`, {
                headers: { authorization: `Bearer ${bobJwt}` }
            }))).rejects.toThrow()
        }
    })

    it('never falls back to Alice cached response when Bob request exceeds the 10s NetworkFirst timeout', async () => {
        let mode: 'alice' | 'bob-slow' = 'alice'
        const fetchMock = vi.fn((input: RequestInfo | URL) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            expect(url).toBe('http://hub.test/api/sessions')
            if (mode === 'alice') {
                return Promise.resolve(jsonResponse({ sessions: [{ id: 'alice-secret-session' }] }))
            }
            return new Promise<Response>((resolve) => {
                setTimeout(() => {
                    resolve(jsonResponse({ sessions: [{ id: 'bob-session' }] }))
                }, 12_000)
            })
        })
        vi.stubGlobal('fetch', fetchMock)

        const sw = await createSwHarness()

        // Alice populates api-sessions.
        const aliceRes = await sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${aliceJwt1}` }
        }))
        expect(await aliceRes.json()).toEqual({ sessions: [{ id: 'alice-secret-session' }] })

        // Bob sends a slow request that exceeds the 10s timeout.
        vi.useFakeTimers()
        mode = 'bob-slow'
        const bobPromise = sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${bobJwt}` }
        }))

        // Advance past the 10s NetworkFirst timeout; must NOT resolve early with Alice's cached 200.
        await vi.advanceTimersByTimeAsync(10_500)
        let settledEarly = false
        void bobPromise.then(() => {
            settledEarly = true
        })
        await Promise.resolve()
        expect(settledEarly).toBe(false)

        // When Bob's slow network response finally arrives at 12s, Bob gets Bob's own data.
        await vi.advanceTimersByTimeAsync(2_000)
        const bobRes = await bobPromise
        expect(await bobRes.json()).toEqual({ sessions: [{ id: 'bob-session' }] })
    })

    it('keeps offline cache fallback across same-identity JWT refresh, but isolates different subjects, namespaces, hubs, and unauthenticated requests', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const req = input instanceof Request ? input : new Request(input)
            const auth = req.headers.get('authorization')
            if (auth === `Bearer ${aliceJwt1}`) {
                return jsonResponse({ sessions: [{ id: 'alice-default' }] })
            }
            if (auth === `Bearer ${bobJwt}`) {
                return jsonResponse({ sessions: [{ id: 'bob-work' }] })
            }
            return jsonResponse({ sessions: [{ id: 'unexpected' }] })
        })
        vi.stubGlobal('fetch', fetchMock)

        const sw = await createSwHarness()

        // Alice populates cache on hub.test.
        await sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${aliceJwt1}` }
        }))
        // Bob populates cache on hub.test.
        await sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${bobJwt}` }
        }))

        // Network goes offline.
        fetchMock.mockRejectedValue(new TypeError('offline'))

        // Same-identity refresh (aliceJwt2) still receives Alice's cached response.
        const aliceOffline = await sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${aliceJwt2}` }
        }))
        expect(await aliceOffline.json()).toEqual({ sessions: [{ id: 'alice-default' }] })

        // Same subject in a different namespace ('work') must fail closed.
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${aliceWorkJwt}` }
        }))).rejects.toThrow()

        // Different subject in the same namespace ('work') must fail closed.
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${carolJwt}` }
        }))).rejects.toThrow()

        // Same identity on a different hub origin must fail closed.
        await expect(sw.dispatchFetch(new Request('http://other-hub.test/api/sessions', {
            headers: { authorization: `Bearer ${aliceJwt1}` }
        }))).rejects.toThrow()

        // Unauthenticated or malformed-token requests must fail closed and never cache.
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/sessions'))).rejects.toThrow()
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: 'Bearer not-a-jwt' }
        }))).rejects.toThrow()

        // Even if an unauthenticated request somehow got a 200, it must not be cached.
        fetchMock.mockResolvedValueOnce(jsonResponse({ sessions: [{ id: 'unauth' }] }))
        await sw.dispatchFetch(new Request('http://hub.test/api/sessions'))
        fetchMock.mockRejectedValue(new TypeError('offline'))
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/sessions'))).rejects.toThrow()
    })

    it('deletes all authenticated API caches when receiving CLEAR_API_CACHES message', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ ok: true })))
        const sw = await createSwHarness()

        for (const path of ['/api/sessions', '/api/sessions/s-1', '/api/machines']) {
            await sw.dispatchFetch(new Request(`http://hub.test${path}`, {
                headers: { authorization: `Bearer ${aliceJwt1}` }
            }))
        }

        expect(await sw.caches.has('api-sessions')).toBe(true)
        expect(await sw.caches.has('api-session-detail')).toBe(true)
        expect(await sw.caches.has('api-machines')).toBe(true)

        await sw.dispatchMessage({ type: 'CLEAR_API_CACHES' })

        expect(await sw.caches.has('api-sessions')).toBe(false)
        expect(await sw.caches.has('api-session-detail')).toBe(false)
        expect(await sw.caches.has('api-machines')).toBe(false)
    })

    it('preserves the new identity newly cached /api/sessions response when CLEAR_API_CACHES runs with preserveIdentity after switch', async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            if (url.endsWith('/api/sessions')) {
                return jsonResponse({ sessions: [{ id: 'from-initial-alice' }] })
            }
            return jsonResponse({ ok: true })
        })
        vi.stubGlobal('fetch', fetchMock)
        const sw = await createSwHarness()

        for (const path of ['/api/sessions', '/api/sessions/s-1', '/api/machines']) {
            await sw.dispatchFetch(new Request(`http://hub.test${path}`, {
                headers: { authorization: `Bearer ${aliceJwt1}` }
            }))
        }

        // Bob caches his first /api/sessions response before the SW processes CLEAR_API_CACHES.
        fetchMock.mockResolvedValueOnce(jsonResponse({ sessions: [{ id: 'bob-work' }] }))
        const bobInitial = await sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${bobJwt}` }
        }))
        expect(await bobInitial.json()).toEqual({ sessions: [{ id: 'bob-work' }] })

        const { decodeJwtIdentityKey } = await import('./lib/authIdentity')
        const bobIdentity = decodeJwtIdentityKey(bobJwt)
        expect(bobIdentity).not.toBeNull()

        await sw.dispatchMessage({ type: 'CLEAR_API_CACHES', preserveIdentity: bobIdentity })

        fetchMock.mockRejectedValue(new TypeError('offline'))
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${aliceJwt1}` }
        }))).rejects.toThrow()
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/sessions/s-1', {
            headers: { authorization: `Bearer ${aliceJwt1}` }
        }))).rejects.toThrow()
        await expect(sw.dispatchFetch(new Request('http://hub.test/api/machines', {
            headers: { authorization: `Bearer ${aliceJwt1}` }
        }))).rejects.toThrow()

        const bobOffline = await sw.dispatchFetch(new Request('http://hub.test/api/sessions', {
            headers: { authorization: `Bearer ${bobJwt}` }
        }))
        expect(await bobOffline.json()).toEqual({ sessions: [{ id: 'bob-work' }] })
    })
})

describe('Service Worker push audience gating', () => {
    beforeEach(() => {
        vi.stubGlobal('indexedDB', createFakeIndexedDB())
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    const aliceAudience = { ns: 'default', sub: 'alice-sub' }
    const bobAudience = { ns: 'work', sub: 'bob-sub' }

    async function storeAudience(audience: { ns: string; sub: string } | null): Promise<SwHarness> {
        const sw = await createSwHarness()
        await sw.dispatchMessage({ type: 'push-audience', audience })
        return sw
    }

    it('shows the original notification when the payload audience matches the stored audience', async () => {
        const sw = await storeAudience(aliceAudience)
        await sw.dispatchPush({
            title: 'Ready for input',
            body: 'agent is waiting',
            tag: 'session-1',
            data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1' },
            audience: aliceAudience
        })
        expect(sw.showNotification).toHaveBeenCalledWith('Ready for input', {
            body: 'agent is waiting',
            icon: '/pwa-192x192.png',
            badge: '/pwa-64x64.png',
            data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1', __hapiAudience: aliceAudience },
            tag: 'session-1'
        })
    })

    it('shows a generic notification when the payload audience does not match the stored audience', async () => {
        const sw = await storeAudience(aliceAudience)
        await sw.dispatchPush({
            title: 'Ready for input',
            body: 'agent is waiting',
            tag: 'session-1',
            data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1' },
            audience: bobAudience
        })
        expect(sw.showNotification).toHaveBeenCalledTimes(1)
        expect(sw.showNotification).toHaveBeenCalledWith('HAPI', expect.objectContaining({
            body: 'New activity in another account'
        }))
        const options = sw.showNotification.mock.calls[0][1] as Record<string, unknown>
        // A fixed tag collapses repeated mismatched pushes into one instead of
        // stacking; the payload's own tag must never leak into it.
        expect(options.tag).toBe('push-audience-mismatch')
        expect((options.data as { url?: string } | undefined)?.url).toBeUndefined()
    })

    it('shows a generic notification when the stored audience shares the namespace but differs by subject', async () => {
        const sw = await storeAudience({ ns: 'default', sub: 'alice-sub' })
        await sw.dispatchPush({
            title: 'Ready for input',
            body: 'agent is waiting',
            tag: 'session-1',
            audience: { ns: 'default', sub: 'bob-sub' }
        })
        expect(sw.showNotification).toHaveBeenCalledTimes(1)
        expect(sw.showNotification).toHaveBeenCalledWith('HAPI', expect.objectContaining({
            body: 'New activity in another account'
        }))
    })

    it('shows a generic notification when no audience is stored', async () => {
        const sw = await createSwHarness()
        await sw.dispatchPush({
            title: 'Ready for input',
            body: 'agent is waiting',
            tag: 'session-1',
            audience: aliceAudience
        })
        expect(sw.showNotification).toHaveBeenCalledTimes(1)
        expect(sw.showNotification).toHaveBeenCalledWith('HAPI', expect.objectContaining({
            body: 'New activity in another account'
        }))
        const options = sw.showNotification.mock.calls[0][1] as Record<string, unknown>
        expect(options.tag).toBe('push-audience-mismatch')
        expect(options.data).toBeUndefined()
    })

    it('passes an untagged payload through unchanged even when an audience is stored', async () => {
        const sw = await storeAudience(aliceAudience)
        await sw.dispatchPush({
            title: 'Ready for input',
            body: 'agent is waiting',
            tag: 'session-1',
            data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1' }
        })
        expect(sw.showNotification).toHaveBeenCalledWith('Ready for input', {
            body: 'agent is waiting',
            icon: '/pwa-192x192.png',
            badge: '/pwa-64x64.png',
            data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1' },
            tag: 'session-1'
        })
    })

    it('deletes the stored audience when writing the new one fails so the next tagged push stays generic', async () => {
        const control = { failPut: false }
        vi.stubGlobal('indexedDB', createFakeIndexedDB(control))
        const sw = await createSwHarness()
        await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience })

        // The identity switch to Bob fails to persist: the stale Alice record
        // must not survive, or Alice's tagged pushes would still match it.
        control.failPut = true
        await sw.dispatchMessage({ type: 'push-audience', audience: bobAudience })
        control.failPut = false

        await sw.dispatchPush({
            title: 'Ready for input',
            body: 'agent is waiting',
            tag: 'session-1',
            audience: aliceAudience
        })
        expect(sw.showNotification).toHaveBeenCalledTimes(1)
        expect(sw.showNotification).toHaveBeenCalledWith('HAPI', expect.objectContaining({
            body: 'New activity in another account'
        }))
    })

    it('keeps the stored audience across a simulated worker restart', async () => {
        await storeAudience(aliceAudience)
        // Re-importing the worker with the same IndexedDB factory simulates a
        // restart: module state is gone, persisted state must remain.
        const sw = await createSwHarness()
        await sw.dispatchPush({
            title: 'Ready for input',
            body: 'agent is waiting',
            audience: aliceAudience
        })
        expect(sw.showNotification).toHaveBeenCalledWith('Ready for input', expect.objectContaining({
            body: 'agent is waiting'
        }))
    })

    it('rejects a delayed push audience update from a stale tab after another tab validates a newer account', async () => {
        const sw = await createSwHarness()
        const { postPushAudience } = await import('./lib/pushAudience')
        const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
        let resolveReady!: (registration: { active: { postMessage: (msg: unknown) => void } }) => void
        const ready = new Promise<{ active: { postMessage: (msg: unknown) => void } }>((resolve) => {
            resolveReady = resolve
        })
        const delayedPost = vi.fn((msg: unknown) => {
            void sw.dispatchMessage(msg)
        })
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: { controller: null, ready }
        })

        try {
            let tabStillOwnsIdentity = true
            postPushAudience(aliceAudience, {
                revision: 100,
                shouldPost: () => tabStillOwnsIdentity,
            })

            // Another tab validates Bob at a newer revision and updates the worker.
            tabStillOwnsIdentity = false
            await sw.dispatchMessage({ type: 'push-audience', audience: bobAudience, revision: 200 })

            // Stale tab's serviceWorker.ready resolves late: fallback must recheck and skip posting.
            resolveReady({ active: { postMessage: delayedPost } })
            await Promise.resolve()
            await Promise.resolve()
            expect(delayedPost).not.toHaveBeenCalled()

            // Even if a stale revision message was already in flight, the worker must discard it.
            await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience, revision: 100 })

            await sw.dispatchPush({
                title: 'Alice secret session',
                body: 'agent is waiting',
                audience: aliceAudience
            })
            expect(sw.showNotification).toHaveBeenCalledWith('HAPI', expect.objectContaining({
                body: 'New activity in another account'
            }))
        } finally {
            if (originalDescriptor) {
                Object.defineProperty(navigator, 'serviceWorker', originalDescriptor)
            } else {
                Reflect.deleteProperty(navigator, 'serviceWorker')
            }
        }
    })

    it('reveals Access-gated details only when the stored audience matches and redacts them on mismatch', async () => {
        const sw = await storeAudience(aliceAudience)
        const gatedPayload = {
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: aliceAudience,
            details: {
                title: 'Ready for input',
                body: 'agent is waiting in secret-session',
                tag: 'session-1',
                data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1' }
            }
        }

        await sw.dispatchPush(gatedPayload)
        expect(sw.showNotification).toHaveBeenLastCalledWith('Ready for input', {
            body: 'agent is waiting in secret-session',
            icon: '/pwa-192x192.png',
            badge: '/pwa-64x64.png',
            data: { type: 'input-request', sessionId: 'session-1', url: '/sessions/session-1', __hapiAudience: aliceAudience },
            tag: 'session-1'
        })

        // Switch stored audience to Bob: the same gated payload must stay generic.
        await sw.dispatchMessage({ type: 'push-audience', audience: bobAudience })
        await sw.dispatchPush(gatedPayload)
        expect(sw.showNotification).toHaveBeenLastCalledWith('HAPI', {
            body: 'New activity in another account',
            icon: '/pwa-192x192.png',
            badge: '/pwa-64x64.png',
            tag: 'push-audience-mismatch'
        })
    })

    it('dismisses visible detailed notifications from an outgoing Access account on audience switch or clear', async () => {
        const sw = await createSwHarness()
        await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience, revision: 100 })

        await sw.dispatchPush({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: aliceAudience,
            details: {
                title: 'Ready for input',
                body: 'alice secret session',
                tag: 'session-alice',
                data: { type: 'input-request', sessionId: 'session-alice', url: '/sessions/session-alice' }
            }
        })
        await sw.dispatchPush({
            title: 'Untagged',
            body: 'token session',
            tag: 'session-token',
            data: { type: 'input-request', sessionId: 'session-token', url: '/sessions/session-token' }
        })
        const [aliceNotif, untaggedNotif] = sw.activeNotifications

        // Switching to Bob dismisses Alice's detailed notification but leaves untagged ones.
        await sw.dispatchMessage({ type: 'push-audience', audience: bobAudience, revision: 200 })
        expect(aliceNotif.close).toHaveBeenCalledTimes(1)
        expect(untaggedNotif.close).not.toHaveBeenCalled()

        await sw.dispatchPush({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: bobAudience,
            details: { title: 'Bob alert', body: 'bob session', tag: 'session-bob' }
        })
        const bobNotif = sw.activeNotifications.find((item) => item.title === 'Bob alert')!

        // A rejected stale revision must not dismiss Bob's notification.
        await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience, revision: 100 })
        expect(bobNotif.close).not.toHaveBeenCalled()

        // Clearing the audience dismisses Bob's detailed notification while leaving untagged ones.
        await sw.dispatchMessage({ type: 'push-audience', audience: null, revision: 300 })
        expect(bobNotif.close).toHaveBeenCalledTimes(1)
        expect(untaggedNotif.close).not.toHaveBeenCalled()
    })

    it('skips dismissing active Access notifications when IndexedDB write or read fails', async () => {
        const control = { failPut: false, failRead: false }
        vi.stubGlobal('indexedDB', createFakeIndexedDB(control))
        const sw = await createSwHarness()
        await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience, revision: 100 })

        await sw.dispatchPush({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: aliceAudience,
            details: { title: 'Alice alert', body: 'alice session', tag: 'session-alice' }
        })
        const [aliceNotif] = sw.activeNotifications

        // A failed IndexedDB write deletes the stored record so future pushes stay
        // generic, but must not close the active account's existing notifications.
        control.failPut = true
        await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience, revision: 200 })
        control.failPut = false
        expect(aliceNotif.close).not.toHaveBeenCalled()

        // A failed IndexedDB read after writing must also skip dismissal.
        control.failRead = true
        await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience, revision: 300 })
        control.failRead = false
        expect(aliceNotif.close).not.toHaveBeenCalled()

        // An explicit clear that succeeds still dismisses Alice's notification.
        await sw.dispatchMessage({ type: 'push-audience', audience: null, revision: 400 })
        expect(aliceNotif.close).toHaveBeenCalledTimes(1)
    })

    it('serializes tagged push display with concurrent audience changes so outgoing details cannot outlive dismissal', async () => {
        const sw = await createSwHarness()
        await sw.dispatchMessage({ type: 'push-audience', audience: aliceAudience, revision: 100 })

        let notifyShowStarted!: () => void
        const showStarted = new Promise<void>((resolve) => { notifyShowStarted = resolve })
        let releaseShow!: () => void
        const showGate = new Promise<void>((resolve) => { releaseShow = resolve })

        const originalShow = sw.showNotification.getMockImplementation() as (
            title: string,
            options?: { data?: unknown }
        ) => Promise<void>
        sw.showNotification.mockImplementationOnce(async (title: string, options?: { data?: unknown }) => {
            notifyShowStarted()
            await showGate
            await originalShow(title, options)
        })

        // Start a tagged push for Alice whose showNotification is still in flight.
        const pushPromise = sw.dispatchPush({
            title: 'HAPI',
            body: 'New activity',
            tag: 'push-audience-gated',
            audience: aliceAudience,
            details: { title: 'Alice secret', body: 'in-flight notification', tag: 'session-alice' }
        })
        await showStarted

        // Switch to Bob while Alice's showNotification has not finished yet.
        const switchPromise = sw.dispatchMessage({ type: 'push-audience', audience: bobAudience, revision: 200 })
        await new Promise((resolve) => setTimeout(resolve, 25))

        // Complete Alice's showNotification; Bob's serialized dismissal must close it.
        releaseShow()
        await Promise.all([pushPromise, switchPromise])

        expect(sw.activeNotifications).toHaveLength(0)
    })
})
