import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProxyGate, AuthProxyRedirectError, buildAuthProxyReauthUrl, fetchCredentialThroughAuthProxy, fetchThroughAuthProxy, isCleartextOrigin, openAuthProxySignIn, REDIRECT_PROBE_INTERVAL_MS } from './authProxy'

function opaqueRedirect(): Response {
    return { type: 'opaqueredirect', status: 0, ok: false } as Response
}

describe('isCleartextOrigin', () => {
    it('is false for HTTPS, on any host', () => {
        expect(isCleartextOrigin(new URL('https://192.168.1.50:3006/'))).toBe(false)
    })

    it('is false for plain HTTP on loopback -- that traffic never leaves the machine', () => {
        expect(isCleartextOrigin(new URL('http://localhost:3006/'))).toBe(false)
        expect(isCleartextOrigin(new URL('http://127.0.0.1:3006/'))).toBe(false)
        expect(isCleartextOrigin(new URL('http://[::1]:3006/'))).toBe(false)
    })

    it('is true for plain HTTP on a non-loopback host -- the documented cleartext-LAN case', () => {
        expect(isCleartextOrigin(new URL('http://192.168.1.50:3006/'))).toBe(true)
    })
})

describe('fetchThroughAuthProxy', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
        vi.unstubAllGlobals()
    })

    it('gives each controlled no-store GET a distinct URL while preserving the hub and query', async () => {
        vi.stubGlobal('navigator', { serviceWorker: { controller: {} } })
        fetchMock.mockResolvedValue(Response.json({}))
        const input = 'https://hub.example/api/machines?filter=online'
        await fetchThroughAuthProxy(input, { cache: 'no-store' })
        await fetchThroughAuthProxy(input, { method: 'GET', cache: 'no-store' })
        const urls = fetchMock.mock.calls.map(([url]) => new URL(url))
        expect(urls[0].href).not.toBe(urls[1].href)
        for (const url of urls) {
            expect(url.origin + url.pathname).toBe('https://hub.example/api/machines')
            expect(url.searchParams.get('filter')).toBe('online')
        }
    })

    it('leaves ordinary GETs and no-store writes unchanged under a service worker', async () => {
        vi.stubGlobal('navigator', { serviceWorker: { controller: {} } })
        fetchMock.mockResolvedValue(Response.json({}))
        await fetchThroughAuthProxy('/api/sessions')
        await fetchThroughAuthProxy('/api/auth', { method: 'POST', cache: 'no-store' })
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/sessions', '/api/auth'])
    })

    it('returns a normal response as is and asks for a manual redirect', async () => {
        const response = { type: 'basic', status: 200, ok: true } as Response
        fetchMock.mockResolvedValueOnce(response)

        await expect(fetchThroughAuthProxy('/api/auth')).resolves.toBe(response)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
    })

    it('keeps the caller init, including its abort signal, on the first request', async () => {
        fetchMock.mockResolvedValueOnce({ type: 'basic', status: 200, ok: true } as Response)
        const signal = new AbortController().signal

        await fetchThroughAuthProxy('/api/sessions/s/export', { method: 'GET', signal })
        const firstInit = fetchMock.mock.calls[0][1] as RequestInit
        expect(firstInit.signal).toBe(signal)
        expect(firstInit).toMatchObject({ method: 'GET', redirect: 'manual' })
    })

    it('retries an opaqueredirect with the caller init and returns the retry response', async () => {
        const retry = { type: 'basic', status: 200, ok: true } as Response
        fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockResolvedValueOnce(retry)

        const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' } }
        await expect(fetchThroughAuthProxy('https://h.example/api/auth', init)).resolves.toBe(retry)
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(fetchMock.mock.calls[1][1]).toBe(init)
        expect(fetchMock.mock.calls[1][1]).not.toHaveProperty('redirect')
    })

    it('throws AuthProxyRedirectError when the retry rejects with a TypeError', async () => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))

        const error = await fetchThroughAuthProxy('https://h.example/api/auth').catch((e) => e)
        expect(error).toBeInstanceOf(AuthProxyRedirectError)
        expect(error.name).toBe('AuthProxyRedirectError')
        expect(error.hubOrigin).toBe('https://h.example')
    })

    it('uses window.location.origin for a relative input', async () => {
        fetchMock
            .mockReset()
            .mockResolvedValueOnce(opaqueRedirect())
            .mockRejectedValueOnce(new TypeError('Failed to fetch'))

        const error = await fetchThroughAuthProxy('/api/auth').catch((e) => e)
        expect(error).toBeInstanceOf(AuthProxyRedirectError)
        expect(error.hubOrigin).toBe(window.location.origin)
    })

    it('propagates a non-TypeError rejection from the retry unchanged', async () => {
        const failure = new RangeError('boom')
        fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockRejectedValueOnce(failure)

        await expect(fetchThroughAuthProxy('/api/auth')).rejects.toBe(failure)
    })

    it('propagates a first-call rejection unchanged without retrying', async () => {
        const failure = new TypeError('Failed to fetch')
        fetchMock.mockRejectedValueOnce(failure)

        await expect(fetchThroughAuthProxy('/api/auth')).rejects.toBe(failure)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })
})

describe('AuthProxyGate', () => {
    let fetchMock: ReturnType<typeof vi.fn>
    const redirected = async (_input: unknown, init?: RequestInit) => {
        if (init?.redirect === 'manual') return opaqueRedirect()
        throw new TypeError('Failed to fetch')
    }

    beforeEach(() => {
        vi.useFakeTimers()
        fetchMock = vi.fn(redirected)
        vi.stubGlobal('fetch', fetchMock)
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    it('sends one request per interval while requests are redirected and all of them afterwards', async () => {
        const gate = new AuthProxyGate()
        const listener = vi.fn()
        gate.subscribe(listener)

        await expect(gate.fetch('/api/a')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(gate.isRedirected()).toBe(true)
        expect(listener).toHaveBeenCalledTimes(1)
        expect(fetchMock).toHaveBeenCalledTimes(2)

        await expect(gate.fetch('/api/b')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(fetchMock).toHaveBeenCalledTimes(2)

        vi.advanceTimersByTime(REDIRECT_PROBE_INTERVAL_MS)
        const probes = [gate.fetch('/api/c'), gate.fetch('/api/d')]
        for (const probe of probes) await expect(probe).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(fetchMock.mock.calls.slice(2).map(([url]) => url)).toEqual(['/api/c', '/api/c'])

        fetchMock.mockImplementation(async () => new Response('{}'))
        vi.advanceTimersByTime(REDIRECT_PROBE_INTERVAL_MS)
        await gate.fetch('/api/e')
        expect(gate.isRedirected()).toBe(false)
        expect(listener).toHaveBeenCalledTimes(2)
        await gate.fetch('/api/f')
        expect(fetchMock).toHaveBeenCalledTimes(6)
    })

    it('can be asked to let the next request through early', async () => {
        const gate = new AuthProxyGate()
        await expect(gate.fetch('/api/a')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        fetchMock.mockImplementation(async () => new Response('{}'))
        await expect(gate.fetch('/api/b')).rejects.toBeInstanceOf(AuthProxyRedirectError)

        gate.allowProbe()
        await gate.fetch('/api/c')
        expect(gate.isRedirected()).toBe(false)
    })

    it('does not take the answer to an earlier request for the end of the redirects', async () => {
        const gate = new AuthProxyGate()
        let answer!: (response: Response) => void
        fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { answer = resolve }))
        const earlier = gate.fetch('/api/slow')
        await expect(gate.fetch('/api/a')).rejects.toBeInstanceOf(AuthProxyRedirectError)

        answer(new Response('{}'))
        await earlier
        expect(gate.isRedirected()).toBe(true)
    })

    it('neither starts nor ends on an ordinary network error', async () => {
        const gate = new AuthProxyGate()
        fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await expect(gate.fetch('/api/a')).rejects.toBeInstanceOf(TypeError)
        expect(gate.isRedirected()).toBe(false)

        await expect(gate.fetch('/api/b')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        vi.advanceTimersByTime(REDIRECT_PROBE_INTERVAL_MS)
        fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await expect(gate.fetch('/api/c')).rejects.toBeInstanceOf(TypeError)
        expect(gate.isRedirected()).toBe(true)
    })
})

describe('fetchCredentialThroughAuthProxy', () => {
    let originalFetch: typeof globalThis.fetch
    let fetchMock: ReturnType<typeof vi.fn>

    beforeEach(() => {
        originalFetch = globalThis.fetch
        fetchMock = vi.fn()
        globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
    })

    afterEach(() => {
        globalThis.fetch = originalFetch
    })

    it('returns a normal response as is, same as fetchThroughAuthProxy', async () => {
        const response = { type: 'basic', status: 200, ok: true } as Response
        fetchMock.mockResolvedValueOnce(response)

        await expect(fetchCredentialThroughAuthProxy('/api/settings/github-credential')).resolves.toBe(response)
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' })
    })

    it('refuses outright on an intercepted redirect, never attempting the retry -- even when the retry would otherwise have succeeded', async () => {
        // Unlike fetchThroughAuthProxy, there is no body-presence check and
        // no opt-out: routing a call through THIS function is itself the
        // declaration that the body carries a credential GitHub (not HAPI)
        // controls, which HAPI cannot revoke if leaked. Queuing a response
        // for the retry anyway (rather than leaving it unconfigured) proves
        // this is a deliberate, unconditional refusal, not a retry that
        // merely happens to fail on its own.
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockResolvedValueOnce({ type: 'basic', status: 200, ok: true } as Response)

        const init: RequestInit = { method: 'PUT', body: JSON.stringify({ token: 'github_pat_secret', expectedRevision: 0 }) }
        const error = await fetchCredentialThroughAuthProxy('https://h.example/api/settings/github-credential', init).catch((e) => e)

        expect(error).toBeInstanceOf(AuthProxyRedirectError)
        expect(error.hubOrigin).toBe('https://h.example')
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('refuses outright even for a bodyless request (DELETE/recheck) -- the refusal is unconditional, not gated on body presence', async () => {
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockResolvedValueOnce({ type: 'basic', status: 200, ok: true } as Response)

        const error = await fetchCredentialThroughAuthProxy('https://h.example/api/settings/github-credential', { method: 'DELETE' }).catch((e) => e)

        expect(error).toBeInstanceOf(AuthProxyRedirectError)
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })
})

describe('buildAuthProxyReauthUrl', () => {
    it('builds a cache-busting reauth url on the hub origin', () => {
        expect(buildAuthProxyReauthUrl('https://h.example', 123)).toBe('https://h.example/?hapi_reauth=123')
    })
})

describe('openAuthProxySignIn', () => {
    it('assigns in place when the hub is the current origin', () => {
        const assign = vi.fn()
        const open = vi.fn()
        const win = { location: { origin: 'https://app.example', assign }, open } as unknown as Window

        openAuthProxySignIn('https://app.example', win)

        expect(assign).toHaveBeenCalledTimes(1)
        expect(assign.mock.calls[0][0]).toMatch(/^https:\/\/app\.example\/\?hapi_reauth=\d+$/)
        expect(open).not.toHaveBeenCalled()
    })

    it('opens a new tab when the hub is a different origin', () => {
        const assign = vi.fn()
        const open = vi.fn()
        const win = { location: { origin: 'https://app.example', assign }, open } as unknown as Window

        openAuthProxySignIn('https://hub.example', win)

        expect(open).toHaveBeenCalledTimes(1)
        expect(open.mock.calls[0][0]).toMatch(/^https:\/\/hub\.example\/\?hapi_reauth=\d+$/)
        expect(open.mock.calls[0][1]).toBe('_blank')
        expect(open.mock.calls[0][2]).toBe('noopener,noreferrer')
        expect(assign).not.toHaveBeenCalled()
    })
})
