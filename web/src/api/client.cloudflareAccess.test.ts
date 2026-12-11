import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from './client'

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' }
    })
}

function fakeJwt(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
    const fn = vi.fn(handler)
    vi.stubGlobal('fetch', fn)
    return fn
}

afterEach(() => {
    vi.unstubAllGlobals()
})

function attachmentResponse(): Response {
    return new Response('attachment-bytes', {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' }
    })
}

// Blob runtimes differ: some ship Blob without text(), others return a
// Blob that the environment's FileReader rejects as foreign. Prefer the
// direct API and fall back to FileReader only when text() is missing.
async function readBlobAsText(blob: Blob): Promise<string> {
    if (typeof (blob as { text?: unknown }).text === 'function') {
        return await blob.text()
    }
    return await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
        reader.readAsText(blob)
    })
}

describe('ApiClient — Cloudflare Access auth', () => {
    it('getAuthMethods GETs /api/auth/methods same-origin with no-store', async () => {
        const fetchMock = mockFetch(async (url, init) => {
            expect(url).toBe('http://hub.test/api/auth/methods')
            expect(init?.method ?? 'GET').toBe('GET')
            expect(new Headers(init?.headers).get('cache-control')).toBe('no-store')
            return jsonResponse({ cloudflareAccess: true })
        })

        const client = new ApiClient('', { baseUrl: 'http://hub.test' })
        await expect(client.getAuthMethods()).resolves.toEqual({ cloudflareAccess: true })
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('getAuthMethods throws ApiError on failure', async () => {
        mockFetch(async () => jsonResponse({ error: 'Not Found' }, 404))
        const client = new ApiClient('', { baseUrl: 'http://hub.test' })
        await expect(client.getAuthMethods()).rejects.toMatchObject({ status: 404 })
    })

    it('authenticateWithCloudflare GETs /api/auth/cloudflare and returns the AuthResponse', async () => {
        const fetchMock = mockFetch(async (url, init) => {
            expect(url).toBe('http://hub.test/api/auth/cloudflare')
            expect(init?.method ?? 'GET').toBe('GET')
            expect(new Headers(init?.headers).get('cache-control')).toBe('no-store')
            return jsonResponse({ token: 'hapi-jwt', user: { id: 1, firstName: 'Web User' } })
        })

        const client = new ApiClient('', { baseUrl: 'http://hub.test' })
        const auth = await client.authenticateWithCloudflare()
        expect(auth.token).toBe('hapi-jwt')
        expect(auth.user.firstName).toBe('Web User')
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('authenticateWithCloudflare surfaces 401/403/503 as ApiError statuses', async () => {
        const client = new ApiClient('', { baseUrl: 'http://hub.test' })

        for (const status of [401, 403, 503]) {
            mockFetch(async () => jsonResponse({ error: 'nope' }, status))
            await expect(client.authenticateWithCloudflare()).rejects.toMatchObject({ status })
        }
    })

    it('authenticate still POSTs the initData/accessToken body (wire compatible)', async () => {
        const fetchMock = mockFetch(async (url, init) => {
            expect(url).toBe('http://hub.test/api/auth')
            expect(init?.method).toBe('POST')
            expect(JSON.parse(String(init?.body))).toEqual({ accessToken: 'token-1' })
            return jsonResponse({ token: 'hapi-jwt', user: { id: 1 } })
        })

        const client = new ApiClient('', { baseUrl: 'http://hub.test' })
        await expect(client.authenticate({ accessToken: 'token-1' })).resolves.toMatchObject({ token: 'hapi-jwt' })
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not attach a bearer token to the Cloudflare auth call', async () => {
        const fetchMock = mockFetch(async (_url, init) => {
            expect(new Headers(init?.headers).has('authorization')).toBe(false)
            return jsonResponse({ token: 'hapi-jwt', user: { id: 1 } })
        })

        const client = new ApiClient('existing-token', { baseUrl: 'http://hub.test' })
        await client.authenticateWithCloudflare()
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('authenticateWithCloudflare throws 401 ApiError on opaqueredirect', async () => {
        mockFetch(async (_url, init) => {
            expect(init?.redirect).toBe('manual')
            return { type: 'opaqueredirect', status: 0, ok: false } as unknown as Response
        })

        const client = new ApiClient('', { baseUrl: 'http://hub.test' })
        await expect(client.authenticateWithCloudflare()).rejects.toMatchObject({
            status: 401,
            code: 'cloudflare_login_required'
        })
    })

    it('request invokes onUnauthorized on 403 Access denied and retries once on success', async () => {
        let calls = 0
        mockFetch(async (_url, init) => {
            calls += 1
            const auth = new Headers(init?.headers).get('authorization')
            if (calls === 1) {
                expect(auth).toBe('Bearer stale-jwt')
                return jsonResponse({ error: 'Access denied' }, 403)
            }
            expect(auth).toBe('Bearer fresh-jwt')
            return jsonResponse({ ok: true })
        })

        const onUnauthorized = vi.fn(async () => 'fresh-jwt')
        const client = new ApiClient('stale-jwt', {
            baseUrl: 'http://hub.test',
            onUnauthorized
        })

        await expect(client.getHubSettings()).resolves.toEqual({ ok: true })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(calls).toBe(2)
    })

    it.each([
        { account: 'alice', replays: true },
        { account: 'bob', replays: false }
    ])('replays a redirected request only when the refreshed identity matches ($account)', async ({ account, replays }) => {
        const tokenFor = (email: string, exp: number) => fakeJwt({
            uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessEmail: email, exp
        })
        const original = tokenFor('alice@example.com', 1)
        const refreshed = tokenFor(`${account}@example.com`, 2)
        const fetchMock = mockFetch(async (_url, init) => {
            const auth = new Headers(init?.headers).get('authorization')
            if (auth === `Bearer ${refreshed}`) return jsonResponse({ sessions: [] })
            if (init?.redirect === 'manual') return { type: 'opaqueredirect' } as Response
            throw new TypeError('Cloudflare sign-in redirect could not be followed')
        })
        const onUnauthorized = vi.fn(async () => refreshed)
        const client = new ApiClient(original, { baseUrl: 'http://hub.test', onUnauthorized })

        if (replays) {
            await expect(client.getSessions()).resolves.toEqual({ sessions: [] })
        } else {
            await expect(client.getSessions()).rejects.toMatchObject({ name: 'AuthProxyRedirectError' })
        }
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(fetchMock).toHaveBeenCalledTimes(replays ? 3 : 2)
    })

    it('does not replay a body-bearing request when refresh switches to a different identity', async () => {
        const ownerAJwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'accessToken' })
        const ownerBJwt = fakeJwt({ uid: 2, ns: 'default', authMethod: 'accessToken' })
        let calls = 0
        mockFetch(async (_url, init) => {
            calls += 1
            expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${ownerAJwt}`)
            expect(init?.method).toBe('PUT')
            expect(init?.body).toBe(JSON.stringify({ notifications: { push: false } }))
            return jsonResponse({ error: 'Unauthorized' }, 401)
        })

        const onUnauthorized = vi.fn(async () => ownerBJwt)
        const client = new ApiClient(ownerAJwt, {
            baseUrl: 'http://hub.test',
            onUnauthorized
        })

        await expect(client.updateHubSettings({ notifications: { push: false } } as never)).rejects.toMatchObject({ status: 401 })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(calls).toBe(1)
    })

    it('request does not invoke onUnauthorized on non-auth 403 responses', async () => {
        mockFetch(async () => jsonResponse({ error: 'Usage summary is only available to the hub owner' }, 403))

        const onUnauthorized = vi.fn(async () => 'fresh-jwt')
        const client = new ApiClient('valid-jwt', {
            baseUrl: 'http://hub.test',
            onUnauthorized
        })

        await expect(client.getUsageSummary()).rejects.toMatchObject({ status: 403 })
        expect(onUnauthorized).not.toHaveBeenCalled()
    })
})

describe('ApiClient — scratchlist attachment reauthentication', () => {
    it.each([
        { label: '401', status: 401, body: { error: 'Invalid token' } },
        { label: '403 Access denied', status: 403, body: { error: 'Access denied' } }
    ])('fetchScratchlistAttachmentBlob refreshes on $label and replays once with the refreshed token', async ({ status, body }) => {
        let calls = 0
        mockFetch(async (_url, init) => {
            calls += 1
            const auth = new Headers(init?.headers).get('authorization')
            if (calls === 1) {
                expect(auth).toBe('Bearer stale-jwt')
                return jsonResponse(body, status)
            }
            expect(auth).toBe('Bearer fresh-jwt')
            return attachmentResponse()
        })

        const onUnauthorized = vi.fn(async () => 'fresh-jwt')
        const client = new ApiClient('stale-jwt', {
            baseUrl: 'http://hub.test',
            onUnauthorized
        })

        const blob = await client.fetchScratchlistAttachmentBlob('session-1', 'attachment-1')
        expect(await readBlobAsText(blob)).toBe('attachment-bytes')
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(calls).toBe(2)
    })

    it('fetchScratchlistAttachmentBlob does not replay when the refresh switches to a different identity', async () => {
        const aliceJwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessEmail: 'alice@example.com' })
        const bobJwt = fakeJwt({ uid: 2, ns: 'work', authMethod: 'cloudflareAccess', cfAccessEmail: 'bob@example.com' })
        let calls = 0
        mockFetch(async (_url, init) => {
            calls += 1
            expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${aliceJwt}`)
            return jsonResponse({ error: 'Invalid token' }, 401)
        })

        const onUnauthorized = vi.fn(async () => bobJwt)
        const client = new ApiClient(aliceJwt, { baseUrl: 'http://hub.test', onUnauthorized })

        await expect(client.fetchScratchlistAttachmentBlob('session-1', 'attachment-1'))
            .rejects.toMatchObject({ status: 401 })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(calls).toBe(1)
    })

    it('fetchScratchlistAttachmentBlob keeps the attachment error when the refresh does not produce a token', async () => {
        mockFetch(async () => jsonResponse({ error: 'Invalid token' }, 401))

        const onUnauthorized = vi.fn(async () => null)
        const client = new ApiClient('stale-jwt', { baseUrl: 'http://hub.test', onUnauthorized })

        await expect(client.fetchScratchlistAttachmentBlob('session-1', 'attachment-1'))
            .rejects.toMatchObject({ status: 401, message: 'Failed to fetch scratchlist attachment (401)' })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
    })

    it('fetchScratchlistAttachmentBlob keeps the attachment error for a non-JSON 403', async () => {
        mockFetch(async () => new Response('<!doctype html><title>Denied</title>', {
            status: 403,
            headers: { 'content-type': 'text/html' }
        }))

        const onUnauthorized = vi.fn(async () => 'fresh-jwt')
        const client = new ApiClient('stale-jwt', { baseUrl: 'http://hub.test', onUnauthorized })

        // A gateway 403 is not an Access rejection: no refresh may run, and
        // the attachment error must survive with its HTTP status.
        await expect(client.fetchScratchlistAttachmentBlob('session-1', 'attachment-1'))
            .rejects.toMatchObject({ status: 403, name: 'ApiError' })
        expect(onUnauthorized).not.toHaveBeenCalled()
    })

    it('fetchScratchlistAttachmentBlob keeps non-auth errors as attachment errors', async () => {
        mockFetch(async () => jsonResponse({ error: 'Not Found' }, 404))

        const onUnauthorized = vi.fn(async () => 'fresh-jwt')
        const client = new ApiClient('stale-jwt', { baseUrl: 'http://hub.test', onUnauthorized })

        await expect(client.fetchScratchlistAttachmentBlob('session-1', 'attachment-1'))
            .rejects.toMatchObject({ status: 404 })
        expect(onUnauthorized).not.toHaveBeenCalled()
    })
})

describe('ApiClient — Access 403 reauthentication on custom fetch paths', () => {
    const customPaths = [
        {
            name: 'getGeneratedImageBlob',
            call: (client: ApiClient) => client.getGeneratedImageBlob('session-1', 'image-1'),
            expectBlob: true
        },
        {
            name: 'bridgeModelError',
            call: (client: ApiClient) => client.bridgeModelError('session-1', 'event-1'),
            expectBlob: false
        },
        {
            name: 'migrateCursorSessionToAcp',
            call: (client: ApiClient) => client.migrateCursorSessionToAcp('session-1'),
            expectBlob: false
        }
    ]

    it.each(customPaths)('$name refreshes on a 403 Access denial and replays once', async ({ call, expectBlob }) => {
        let calls = 0
        mockFetch(async (_url, init) => {
            calls += 1
            const auth = new Headers(init?.headers).get('authorization')
            if (calls === 1) {
                expect(auth).toBe('Bearer stale-jwt')
                return jsonResponse({ error: 'Access denied' }, 403)
            }
            expect(auth).toBe('Bearer fresh-jwt')
            return expectBlob
                ? new Response('image-bytes', { status: 200, headers: { 'content-type': 'image/png' } })
                : jsonResponse({ ok: true })
        })

        const onUnauthorized = vi.fn(async () => 'fresh-jwt')
        const client = new ApiClient('stale-jwt', {
            baseUrl: 'http://hub.test',
            onUnauthorized
        })

        const result = await call(client)
        if (expectBlob) {
            expect(await readBlobAsText(result as Blob)).toBe('image-bytes')
        } else {
            expect(result).toEqual({ ok: true })
        }
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(calls).toBe(2)
    })

    it('bridgeModelError does not replay when the refresh switches to a different identity', async () => {
        const aliceJwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'cloudflareAccess', cfAccessEmail: 'alice@example.com' })
        const bobJwt = fakeJwt({ uid: 2, ns: 'work', authMethod: 'cloudflareAccess', cfAccessEmail: 'bob@example.com' })
        let calls = 0
        mockFetch(async (_url, init) => {
            calls += 1
            expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${aliceJwt}`)
            return jsonResponse({ error: 'Access denied' }, 403)
        })

        const onUnauthorized = vi.fn(async () => bobJwt)
        const client = new ApiClient(aliceJwt, { baseUrl: 'http://hub.test', onUnauthorized })

        await expect(client.bridgeModelError('session-1', 'event-1')).rejects.toMatchObject({ status: 401 })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(calls).toBe(1)
    })
})

describe('ApiClient — custom retry paths keep the original identity', () => {
    const ownerAJwt = fakeJwt({ uid: 1, ns: 'default', authMethod: 'accessToken' })
    const ownerBJwt = fakeJwt({ uid: 2, ns: 'default', authMethod: 'accessToken' })

    it('bridgeModelError does not replay the mutation after refresh switches identity', async () => {
        const authHeaders: (string | null)[] = []
        mockFetch(async (_url, init) => {
            authHeaders.push(new Headers(init?.headers).get('authorization'))
            return jsonResponse({ error: 'Unauthorized' }, 401)
        })

        const onUnauthorized = vi.fn(async () => ownerBJwt)
        const client = new ApiClient(ownerAJwt, { baseUrl: 'http://hub.test', onUnauthorized })

        await expect(client.bridgeModelError('session-1', 'event-1')).rejects.toMatchObject({ status: 401 })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(authHeaders).toEqual([`Bearer ${ownerAJwt}`])
    })

    it('migrateCursorSessionToAcp does not replay the mutation after refresh switches identity', async () => {
        const authHeaders: (string | null)[] = []
        mockFetch(async (_url, init) => {
            authHeaders.push(new Headers(init?.headers).get('authorization'))
            return jsonResponse({ error: 'Unauthorized' }, 401)
        })

        const onUnauthorized = vi.fn(async () => ownerBJwt)
        const client = new ApiClient(ownerAJwt, { baseUrl: 'http://hub.test', onUnauthorized })

        await expect(client.migrateCursorSessionToAcp('session-1')).rejects.toMatchObject({ status: 401 })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(authHeaders).toEqual([`Bearer ${ownerAJwt}`])
    })

    it('getGeneratedImageBlob does not replay the read after refresh switches identity', async () => {
        const authHeaders: (string | null)[] = []
        mockFetch(async (_url, init) => {
            authHeaders.push(new Headers(init?.headers).get('authorization'))
            return jsonResponse({ error: 'Unauthorized' }, 401)
        })

        const onUnauthorized = vi.fn(async () => ownerBJwt)
        const client = new ApiClient(ownerAJwt, { baseUrl: 'http://hub.test', onUnauthorized })

        await expect(client.getGeneratedImageBlob('session-1', 'image-1')).rejects.toMatchObject({ status: 401 })
        expect(onUnauthorized).toHaveBeenCalledTimes(1)
        expect(authHeaders).toEqual([`Bearer ${ownerAJwt}`])
    })
})
