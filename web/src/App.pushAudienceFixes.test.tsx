// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'

vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: vi.fn() }
})

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { api } = useAppContext()
        return <button type="button" onClick={() => void api.getSessions().catch(() => {})}>Fetch Sessions</button>
    },
    useLocation: ({ select }: { select: (loc: { pathname: string }) => unknown }) => select({ pathname: '/sessions' }),
    useMatchRoute: () => () => false,
    useNavigate: () => vi.fn(),
    useRouter: () => ({ history: { location: { pathname: '/sessions', search: '', hash: '', state: {} }, replace: vi.fn() } })
}))
vi.mock('@/hooks/useSSE', () => ({ useSSE: () => ({ subscriptionId: null }) }))
vi.mock('@/hooks/usePushNotifications', () => ({
    pushNotificationsDisabled: () => false,
    usePushNotifications: () => ({ isSupported: false, permission: 'default', subscribe: vi.fn() })
}))
vi.mock('@/hooks/useVisibilityReporter', () => ({ useVisibilityReporter: () => {} }))
vi.mock('@/components/InstallPrompt', () => ({ InstallPrompt: () => null }))
vi.mock('@/components/PwaUpdateBanner', () => ({
    PwaUpdateBanner: () => null,
    PwaUpdateBannerWithStatusOffset: () => null
}))

const pushAudienceMocks = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('@/lib/pushAudience', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/pushAudience')>()
    return { ...actual, postPushAudience: pushAudienceMocks.post }
})

import { App } from './App'

function fakeJwt(sub: string, expOffsetSeconds = 3600): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
        cfAccessSub: sub, cfAccessEmail: `${sub}@example.com`,
        exp: Math.floor(Date.now() / 1000) + expOffsetSeconds
    })}.signature`
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function renderApp() {
    return render(
        <I18nProvider>
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <App />
            </QueryClientProvider>
        </I18nProvider>,
    )
}

describe('App — push audience clearing only on proven identity change', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        pushAudienceMocks.post.mockReset()
        window.history.replaceState(null, '', '/')
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('clears the audience on the stable Telegram not_bound binding screen', async () => {
        window.history.replaceState(null, '', '/?initData=test-init-data')
        const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth') {
                expect(init?.method).toBe('POST')
                return jsonResponse({ error: 'not_bound' }, 401)
            }
            return jsonResponse({ sessions: [] })
        })
        vi.stubGlobal('fetch', fetchMock)

        renderApp()
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith(null, expect.anything()))
    })

    it('keeps another tab\'s audience when Cloudflare discovery fails transiently', async () => {
        const fetchMock = vi.fn(async (input: string | URL) => {
            if (new URL(String(input), window.location.href).pathname === '/api/auth/methods') {
                throw new TypeError('Network request failed')
            }
            return jsonResponse({ sessions: [] })
        })
        vi.stubGlobal('fetch', fetchMock)

        renderApp()
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining('/api/auth/methods'),
            expect.anything(),
        ))

        expect(pushAudienceMocks.post).not.toHaveBeenCalledWith(null)
    })

    it('keeps another tab\'s audience when the initial token exchange fails transiently', async () => {
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ error: 'Authentication service unavailable' }, 503)
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        expect(pushAudienceMocks.post).not.toHaveBeenCalled()
    })

    it('repairs an externally deleted audience on focus and on a deduped token refresh', async () => {
        const activeJwt = { current: fakeJwt('alice') }
        const state = { rejectNextSessions: false }
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ token: activeJwt.current, user: { id: 1, firstName: 'Alice' } })
            if (path === '/api/sessions') {
                if (state.rejectNextSessions) {
                    state.rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything()))

        // Simulate the worker record being deleted out from under this tab.
        pushAudienceMocks.post.mockClear()
        await act(async () => { window.dispatchEvent(new Event('focus')) })
        expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything())

        pushAudienceMocks.post.mockClear()
        // A same-identity refresh issues a new token string; the audience is
        // deduped but must still be re-posted so the record can repair itself.
        activeJwt.current = fakeJwt('alice', 7200)
        state.rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything()))
    })

    it('does not restore a stale audience after another tab validates a different account', async () => {
        const { writeLastIdentityKey } = await import('@/lib/identity-switch')
        const activeJwt = { current: fakeJwt('alice') }
        const state = { rejectNextSessions: false }
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ token: activeJwt.current, user: { id: 1, firstName: 'Alice' } })
            if (path === '/api/sessions') {
                if (state.rejectNextSessions) {
                    state.rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything()))

        // Another tab validated a different account and now owns the shared marker.
        writeLastIdentityKey(window.location.origin, JSON.stringify(['cloudflareAccess', 'work', 'bob-sub', 'bob@example.com', '1']))

        pushAudienceMocks.post.mockClear()
        await act(async () => { window.dispatchEvent(new Event('focus')) })
        await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })

        expect(pushAudienceMocks.post).not.toHaveBeenCalled()
    })

    it('does not clear another tab identity marker or audience on proven sign-out', async () => {
        const { readLastIdentityKey, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const state = { rejectNextSessions: false, revoked: false }
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                if (state.revoked) return jsonResponse({ error: 'Invalid Cloudflare Access assertion' }, 401)
                return jsonResponse({ token: fakeJwt('alice'), user: { id: 1, firstName: 'Alice' } })
            }
            if (path === '/api/sessions') {
                if (state.rejectNextSessions) {
                    state.rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything()))

        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob-sub', 'bob@example.com', '1'])
        writeLastIdentityKey(window.location.origin, bobMarker)
        pushAudienceMocks.post.mockClear()

        state.revoked = true
        state.rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Fetch Sessions' })).not.toBeInTheDocument())
        expect(readLastIdentityKey(window.location.origin)).toBe(bobMarker)
        expect(pushAudienceMocks.post).not.toHaveBeenCalled()
    })

    it('posts the audience when the identity marker cannot be read back', async () => {
        const originalGetItem = Storage.prototype.getItem
        const originalSetItem = Storage.prototype.setItem
        const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
            if (key.startsWith('hapi:last-identity:')) return 'not-json'
            return originalGetItem.call(this, key)
        })
        const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
            if (key.startsWith('hapi:last-identity:')) throw new DOMException('QuotaExceededError')
            return originalSetItem.call(this, key, value)
        })

        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ token: fakeJwt('alice'), user: { id: 1, firstName: 'Alice' } })
            if (path === '/api/sessions') return jsonResponse({ sessions: [] })
            return jsonResponse({ sessions: [] })
        }))

        try {
            renderApp()
            await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything()))
        } finally {
            getItemSpy.mockRestore()
            setItemSpy.mockRestore()
        }
    })

    it('clears the previous push audience on a definitive Hub 403 Access denied unless a newer account replaced it', async () => {
        const { readLastIdentityKey, writeCredentialIdentity, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const aliceMarker = JSON.stringify(['cloudflareAccess', 'default', 'alice-sub', 'alice@example.com', '1'])
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob-sub', 'bob@example.com', '1'])

        // Part 1: Fresh tab gets Hub-issued 403 Access denied while Alice's marker is still current.
        writeLastIdentityKey(window.location.origin, aliceMarker)
        writeCredentialIdentity(window.location.origin, 'access', aliceMarker)
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ error: 'Access denied' }, 403)
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await waitFor(() => expect(pushAudienceMocks.post.mock.calls.some(([aud]) => aud === null)).toBe(true))
        expect(readLastIdentityKey(window.location.origin)).toBeNull()

        // Part 2: Another tab validates Bob while the 403 exchange is in flight; Bob's audience stays intact.
        cleanup()
        pushAudienceMocks.post.mockReset()
        writeLastIdentityKey(window.location.origin, aliceMarker)
        writeCredentialIdentity(window.location.origin, 'access', aliceMarker)
        let finishExchange!: (res: Response) => void
        const pendingExchange = new Promise<Response>((resolve) => { finishExchange = resolve })
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return pendingExchange
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        // Sibling tab signs in as Bob before the 403 response returns.
        writeLastIdentityKey(window.location.origin, bobMarker)
        writeCredentialIdentity(window.location.origin, 'access', bobMarker)
        await act(async () => {
            finishExchange(jsonResponse({ error: 'Access denied' }, 403))
            await pendingExchange
        })
        await act(async () => { await Promise.resolve() })

        expect(pushAudienceMocks.post.mock.calls.some(([aud]) => aud === null)).toBe(false)
        expect(readLastIdentityKey(window.location.origin)).toBe(bobMarker)
    })

    it('clears another tab audience when a previously authenticated tab receives a Hub 403 Access denied', async () => {
        const { readLastIdentityKey, writeCredentialIdentity, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const state = { rejectNextSessions: false, denied: false }
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                if (state.denied) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ token: fakeJwt('alice'), user: { id: 1, firstName: 'Alice' } })
            }
            if (path === '/api/sessions') {
                if (state.rejectNextSessions) {
                    state.rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything()))

        // Bob takes over in another tab, then an unlisted account triggers 403 in Alice's tab.
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob-sub', 'bob@example.com', '1'])
        writeLastIdentityKey(window.location.origin, bobMarker)
        writeCredentialIdentity(window.location.origin, 'access', bobMarker)
        pushAudienceMocks.post.mockClear()

        state.denied = true
        state.rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })

        await waitFor(() => expect(pushAudienceMocks.post.mock.calls.some(([aud]) => aud === null)).toBe(true))
        expect(readLastIdentityKey(window.location.origin)).toBeNull()
    })

    it('revalidates a delayed Access exchange instead of overwriting a newer tab audience', async () => {
        const { readLastIdentityKey, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const aliceJwt = fakeJwt('alice')
        const encode = (value: unknown) => btoa(JSON.stringify(value))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const bobJwt = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
            uid: 1, ns: 'work', authMethod: 'cloudflareAccess',
            cfAccessSub: 'bob', cfAccessEmail: 'bob@example.com',
            exp: Math.floor(Date.now() / 1000) + 3600
        })}.signature`
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob', 'bob@example.com', '1'])

        let finishFirstExchange!: (res: Response) => void
        const firstExchange = new Promise<Response>((resolve) => { finishFirstExchange = resolve })
        let cfExchangeCalls = 0
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                cfExchangeCalls += 1
                if (cfExchangeCalls === 1) return firstExchange
                return jsonResponse({ token: bobJwt, user: { id: 1, firstName: 'Bob' } })
            }
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await waitFor(() => expect(cfExchangeCalls).toBe(1))

        // Another tab signs in as Bob while this tab's Alice exchange is still in flight.
        writeLastIdentityKey(window.location.origin, bobMarker)

        // The delayed Alice response finally arrives; the tab must revalidate instead of publishing Alice.
        await act(async () => {
            finishFirstExchange(jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Alice' } }))
            await firstExchange
        })

        await waitFor(() => expect(cfExchangeCalls).toBe(2))
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'work', sub: 'bob' }, expect.anything()))
        expect(pushAudienceMocks.post).not.toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything())
        expect(readLastIdentityKey(window.location.origin)).toBe(bobMarker)
    })

    it('rechecks the exchange snapshot at boot reconciliation if another tab commits between useAuth and App effect', async () => {
        const { readLastIdentityKey, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const aliceJwt = fakeJwt('alice')
        const encode = (value: unknown) => btoa(JSON.stringify(value))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const bobJwt = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
            uid: 1, ns: 'work', authMethod: 'cloudflareAccess',
            cfAccessSub: 'bob', cfAccessEmail: 'bob@example.com',
            exp: Math.floor(Date.now() / 1000) + 3600
        })}.signature`
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob', 'bob@example.com', '1'])

        let cfExchangeCalls = 0
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                cfExchangeCalls += 1
                if (cfExchangeCalls === 1) {
                    return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Alice' } })
                }
                return jsonResponse({ token: bobJwt, user: { id: 1, firstName: 'Bob' } })
            }
            return jsonResponse({ sessions: [] })
        }))

        // Simulate Bob committing in another tab immediately after useAuth's own
        // final post-exchange revision read (3rd read) and before App's boot
        // reconciliation effect executes.
        const originalGetItem = Storage.prototype.getItem
        let revisionReads = 0
        let bobCommitted = false
        const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
            const value = originalGetItem.call(this, key)
            if (this === localStorage && key === `hapi:last-identity-rev:${window.location.origin}`) {
                revisionReads += 1
                if (!bobCommitted && cfExchangeCalls === 1 && revisionReads === 3) {
                    bobCommitted = true
                    writeLastIdentityKey(window.location.origin, bobMarker)
                }
            }
            return value
        })

        try {
            renderApp()
            await waitFor(() => expect(cfExchangeCalls).toBe(2))
            await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'work', sub: 'bob' }, expect.anything()))
            expect(pushAudienceMocks.post).not.toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything())
            expect(readLastIdentityKey(window.location.origin)).toBe(bobMarker)
        } finally {
            getItemSpy.mockRestore()
        }
    })

    it('shows the retryable auth state instead of staying stuck or mounting stale identity when marker flips repeatedly during retry', async () => {
        const { readLastIdentityKey, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const aliceJwt = fakeJwt('alice')
        const encode = (value: unknown) => btoa(JSON.stringify(value))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const eveJwt = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
            uid: 1, ns: 'work', authMethod: 'cloudflareAccess',
            cfAccessSub: 'eve', cfAccessEmail: 'eve@example.com',
            exp: Math.floor(Date.now() / 1000) + 3600
        })}.signature`
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob', 'bob@example.com', '1'])
        const laterMarkers = [
            JSON.stringify(['cloudflareAccess', 'work', 'carol', 'carol@example.com', '1']),
            JSON.stringify(['cloudflareAccess', 'work', 'dave', 'dave@example.com', '1']),
            JSON.stringify(['cloudflareAccess', 'work', 'eve', 'eve@example.com', '1']),
        ]
        let cfExchangeCalls = 0
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                cfExchangeCalls += 1
                if (cfExchangeCalls >= 2 && cfExchangeCalls <= 4) {
                    const nextMarker = laterMarkers[cfExchangeCalls - 2]
                    if (nextMarker) writeLastIdentityKey(window.location.origin, nextMarker)
                    return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Alice' } })
                }
                if (cfExchangeCalls >= 5) {
                    return jsonResponse({ token: eveJwt, user: { id: 1, firstName: 'Eve' } })
                }
                return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Alice' } })
            }
            return jsonResponse({ sessions: [] })
        }))

        const originalGetItem = Storage.prototype.getItem
        let revisionReads = 0
        let bobCommitted = false
        const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
            const value = originalGetItem.call(this, key)
            if (this === localStorage && key === `hapi:last-identity-rev:${window.location.origin}`) {
                revisionReads += 1
                if (!bobCommitted && cfExchangeCalls === 1 && revisionReads === 3) {
                    bobCommitted = true
                    writeLastIdentityKey(window.location.origin, bobMarker)
                }
            }
            return value
        })

        try {
            renderApp()
            await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument())
            expect(screen.queryByRole('button', { name: 'Fetch Sessions' })).not.toBeInTheDocument()
            expect(cfExchangeCalls).toBe(4)
            expect(readLastIdentityKey(window.location.origin)).toBe(laterMarkers[2])
            expect(pushAudienceMocks.post).not.toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything())
            expect(pushAudienceMocks.post).not.toHaveBeenCalledWith(null, expect.anything())

            // Clicking Retry once the account settles mounts Eve cleanly.
            await act(async () => { screen.getByRole('button', { name: 'Retry' }).click() })
            await waitFor(() => expect(screen.getByRole('button', { name: 'Fetch Sessions' })).toBeInTheDocument())
            await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'work', sub: 'eve' }, expect.anything()))
        } finally {
            getItemSpy.mockRestore()
        }
    })

    it('never mounts the stale identity tree when boot revalidation fails transiently', async () => {
        const { readLastIdentityKey, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const aliceJwt = fakeJwt('alice')
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob', 'bob@example.com', '1'])

        let cfExchangeCalls = 0
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                cfExchangeCalls += 1
                if (cfExchangeCalls === 1) {
                    return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Alice' } })
                }
                return jsonResponse({ error: 'Authentication service unavailable' }, 503)
            }
            return jsonResponse({ sessions: [] })
        }))

        const originalGetItem = Storage.prototype.getItem
        let revisionReads = 0
        let bobCommitted = false
        const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
            const value = originalGetItem.call(this, key)
            if (this === localStorage && key === `hapi:last-identity-rev:${window.location.origin}`) {
                revisionReads += 1
                if (!bobCommitted && cfExchangeCalls === 1 && revisionReads === 3) {
                    bobCommitted = true
                    writeLastIdentityKey(window.location.origin, bobMarker)
                }
            }
            return value
        })

        try {
            renderApp()
            await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument())
            expect(screen.queryByRole('button', { name: 'Fetch Sessions' })).not.toBeInTheDocument()
            expect(cfExchangeCalls).toBe(2)
            expect(readLastIdentityKey(window.location.origin)).toBe(bobMarker)
            expect(pushAudienceMocks.post).not.toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything())
            expect(pushAudienceMocks.post).not.toHaveBeenCalledWith(null, expect.anything())
        } finally {
            getItemSpy.mockRestore()
        }
    })

    it('returns to the retryable localized auth prompt when marker moves again after clicking Retry', async () => {
        localStorage.setItem('hapi-lang', 'ja')
        const { readLastIdentityKey, writeLastIdentityKey } = await import('@/lib/identity-switch')
        const aliceJwt = fakeJwt('alice')
        const encode = (value: unknown) => btoa(JSON.stringify(value))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const heidiJwt = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
            uid: 1, ns: 'work', authMethod: 'cloudflareAccess',
            cfAccessSub: 'heidi', cfAccessEmail: 'heidi@example.com',
            exp: Math.floor(Date.now() / 1000) + 3600
        })}.signature`
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob', 'bob@example.com', '1'])
        const movingMarkers = [
            JSON.stringify(['cloudflareAccess', 'work', 'carol', 'carol@example.com', '1']),
            JSON.stringify(['cloudflareAccess', 'work', 'dave', 'dave@example.com', '1']),
            JSON.stringify(['cloudflareAccess', 'work', 'eve', 'eve@example.com', '1']),
            JSON.stringify(['cloudflareAccess', 'work', 'frank', 'frank@example.com', '1']),
            JSON.stringify(['cloudflareAccess', 'work', 'grace', 'grace@example.com', '1']),
            JSON.stringify(['cloudflareAccess', 'work', 'heidi', 'heidi@example.com', '1']),
        ]
        let cfExchangeCalls = 0
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                cfExchangeCalls += 1
                if (cfExchangeCalls >= 2 && cfExchangeCalls <= 7) {
                    const nextMarker = movingMarkers[cfExchangeCalls - 2]
                    if (nextMarker) writeLastIdentityKey(window.location.origin, nextMarker)
                    return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Alice' } })
                }
                if (cfExchangeCalls >= 8) {
                    return jsonResponse({ token: heidiJwt, user: { id: 1, firstName: 'Heidi' } })
                }
                return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Alice' } })
            }
            return jsonResponse({ sessions: [] })
        }))

        const originalGetItem = Storage.prototype.getItem
        let revisionReads = 0
        let bobCommitted = false
        const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
            const value = originalGetItem.call(this, key)
            if (this === localStorage && key === `hapi:last-identity-rev:${window.location.origin}`) {
                revisionReads += 1
                if (!bobCommitted && cfExchangeCalls === 1 && revisionReads === 3) {
                    bobCommitted = true
                    writeLastIdentityKey(window.location.origin, bobMarker)
                }
            }
            return value
        })

        try {
            renderApp()
            await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument())
            expect(screen.getByText('認証に失敗しました')).toBeInTheDocument()
            expect(cfExchangeCalls).toBe(4)

            // Pressing Retry while another tab keeps moving the marker must return
            // to the same localized retryable error state instead of a silent spinner.
            await act(async () => { screen.getByRole('button', { name: 'Retry' }).click() })
            await waitFor(() => expect(cfExchangeCalls).toBe(7))
            await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument())
            expect(screen.getByText('認証に失敗しました')).toBeInTheDocument()
            expect(screen.queryByRole('button', { name: 'Fetch Sessions' })).not.toBeInTheDocument()
            expect(readLastIdentityKey(window.location.origin)).toBe(movingMarkers[5])
            expect(pushAudienceMocks.post).not.toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything())
            expect(pushAudienceMocks.post).not.toHaveBeenCalledWith(null, expect.anything())

            // Pressing Retry again once the marker settles mounts Heidi cleanly.
            await act(async () => { screen.getByRole('button', { name: 'Retry' }).click() })
            await waitFor(() => expect(screen.getByRole('button', { name: 'Fetch Sessions' })).toBeInTheDocument())
            await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'work', sub: 'heidi' }, expect.anything()))
        } finally {
            getItemSpy.mockRestore()
        }
    })
})
