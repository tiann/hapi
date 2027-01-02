import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthProxyGate, AuthProxyRedirectError, buildAuthProxyReauthUrl, fetchCredentialThroughAuthProxy, fetchThroughAuthProxy, isCleartextOrigin, openAuthProxySignIn } from './authProxy'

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

    it('treats an HTML page behind the redirect as a sign-in page', async () => {
        for (const [status, type] of [[200, 'text/html; charset=utf-8'], [401, 'text/html'], [200, 'Text/HTML']] as const) {
            const page = new Response('<html>Sign in</html>', { status, headers: { 'content-type': type } })
            Object.defineProperty(page, 'redirected', { value: true })
            fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockResolvedValueOnce(page)
            await expect(fetchThroughAuthProxy('/api/sessions')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        }

        const answer = Response.json({ sessions: [] })
        Object.defineProperty(answer, 'redirected', { value: true })
        fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockResolvedValueOnce(answer)
        await expect(fetchThroughAuthProxy('/api/sessions')).resolves.toBe(answer)
    })

    it('treats a page behind the redirect that does not answer in time as a redirect, but not a cancelled request', async () => {
        fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockRejectedValueOnce(new DOMException('', 'TimeoutError'))
        await expect(fetchThroughAuthProxy('/api/sessions')).rejects.toBeInstanceOf(AuthProxyRedirectError)

        fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockRejectedValueOnce(new DOMException('', 'AbortError'))
        await expect(fetchThroughAuthProxy('/api/sessions')).rejects.toMatchObject({ name: 'AbortError' })

        fetchMock.mockRejectedValueOnce(new DOMException('', 'TimeoutError'))
        await expect(fetchThroughAuthProxy('/api/sessions')).rejects.toMatchObject({ name: 'TimeoutError' })
    })

    it('limits the wait for the page behind the redirect, but not for its body, and lets the caller cancel both', async () => {
        vi.useFakeTimers()
        try {
            const pending = (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
            })
            fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockImplementationOnce(pending)
            const stalled = expect(fetchThroughAuthProxy('/api/features')).rejects.toBeInstanceOf(AuthProxyRedirectError)
            await vi.advanceTimersByTimeAsync(15_000)
            await stalled

            const caller = new AbortController()
            fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockImplementationOnce(pending)
            const cancelled = expect(fetchThroughAuthProxy('/api/features', { signal: caller.signal })).rejects.toMatchObject({ name: 'AbortError' })
            await vi.advanceTimersByTimeAsync(1_000)
            caller.abort()
            await cancelled

            const reader = new AbortController()
            fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockResolvedValueOnce(Response.json({}))
            await fetchThroughAuthProxy('/api/features', { signal: reader.signal })
            const { signal } = fetchMock.mock.lastCall![1]
            await vi.advanceTimersByTimeAsync(60_000)
            expect(signal.aborted).toBe(false)
            reader.abort()
            expect(signal.aborted).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it('retries an opaqueredirect with the caller init and returns the retry response', async () => {
        const retry = { type: 'basic', status: 200, ok: true } as Response
        fetchMock.mockResolvedValueOnce(opaqueRedirect()).mockResolvedValueOnce(retry)

        const init: RequestInit = { method: 'POST', headers: { 'content-type': 'application/json' } }
        await expect(fetchThroughAuthProxy('https://h.example/api/auth', init)).resolves.toBe(retry)
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(fetchMock.mock.calls[1][1]).toMatchObject(init)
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
    const PROBE_URL = 'https://hub.example/api/features'
    let fetchMock: ReturnType<typeof vi.fn>
    const redirected = async (_input: unknown, init?: RequestInit) => {
        if (init?.redirect === 'manual') return opaqueRedirect()
        throw new TypeError('Failed to fetch')
    }
    const forwarded = async () => Response.json({ error: 'Missing authorization token' }, { status: 401 })
    const hold = async (gate: AuthProxyGate) => {
        await expect(gate.fetch('/api/a')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(gate.isRedirected()).toBe(true)
        fetchMock.mockClear()
    }

    beforeEach(() => {
        fetchMock = vi.fn(redirected)
        vi.stubGlobal('fetch', fetchMock)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it('holds requests back until a probe is no longer redirected', async () => {
        const gate = new AuthProxyGate({ probeUrl: PROBE_URL })
        const listener = vi.fn()
        gate.subscribe(listener)
        await hold(gate)
        expect(listener).toHaveBeenCalledTimes(1)

        await expect(gate.fetch('/api/b')).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(fetchMock).not.toHaveBeenCalled()

        await gate.probe()
        expect(gate.isRedirected()).toBe(true)
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([PROBE_URL])
        expect(fetchMock.mock.calls[0]![1]).toMatchObject({ cache: 'no-store' })

        fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await gate.probe()
        expect(gate.isRedirected()).toBe(true)

        for (const response of [
            new Response('', { status: 502 }),
            new Response('<html>Sign in</html>', { status: 200 }),
            new Response('<html>Sign in</html>', { status: 401 }),
            Response.json({ error: 'Sign in first' }, { status: 401 })
        ]) {
            fetchMock.mockResolvedValueOnce(response)
            await gate.probe()
            expect(gate.isRedirected()).toBe(true)
        }

        fetchMock.mockImplementation(forwarded)
        await gate.probe()
        expect(gate.isRedirected()).toBe(false)
        expect(listener).toHaveBeenCalledTimes(2)
        await expect(gate.fetch('/api/c')).resolves.toBeInstanceOf(Response)
    })

    it('sends one probe at a time, and none unless requests are redirected', async () => {
        const gate = new AuthProxyGate({ probeUrl: PROBE_URL })
        await gate.probe()
        expect(fetchMock).not.toHaveBeenCalled()

        await hold(gate)
        await Promise.all([gate.probe(), gate.probe()])
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('holds requests back until the work before resuming is done', async () => {
        let finish!: (canResume: boolean) => void
        const beforeResume = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve }))
        const gate = new AuthProxyGate({ probeUrl: PROBE_URL, beforeResume })
        await hold(gate)

        await gate.probe()
        expect(beforeResume).not.toHaveBeenCalled()

        fetchMock.mockImplementation(forwarded)
        const failing = gate.probe()
        await vi.waitFor(() => expect(beforeResume).toHaveBeenCalledTimes(1))
        finish(false)
        await failing
        expect(gate.isRedirected()).toBe(true)

        const probe = gate.probe()
        await vi.waitFor(() => expect(beforeResume).toHaveBeenCalledTimes(2))
        expect(gate.isRedirected()).toBe(true)
        finish(true)
        await probe
        expect(gate.isRedirected()).toBe(false)
    })

    it('ignores the redirect of a request from before the last sign-in', async () => {
        const gate = new AuthProxyGate({ probeUrl: PROBE_URL })
        let fail!: (error: Error) => void
        fetchMock
            .mockResolvedValueOnce(opaqueRedirect())
            .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
        const earlier = gate.fetch('/api/slow')
        await vi.waitFor(() => expect(fail).toBeDefined())
        await hold(gate)
        fetchMock.mockImplementation(forwarded)
        await gate.probe()

        fail(new TypeError('Failed to fetch'))
        await expect(earlier).rejects.toBeInstanceOf(AuthProxyRedirectError)
        expect(gate.isRedirected()).toBe(false)
    })

    it('does not hold requests back after an ordinary network error', async () => {
        const gate = new AuthProxyGate({ probeUrl: PROBE_URL })
        fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await expect(gate.fetch('/api/a')).rejects.toBeInstanceOf(TypeError)
        expect(gate.isRedirected()).toBe(false)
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
