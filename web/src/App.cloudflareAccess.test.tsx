// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { getMessageWindowState, ingestIncomingMessages } from '@/lib/message-window-store'

const routerMocks = vi.hoisted(() => ({
    replace: vi.fn(),
    sendFailed: vi.fn(),
    sessionsLoaded: vi.fn(),
    sessionsFailed: vi.fn(),
    pathname: '/sessions',
    search: ''
}))

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { api, token } = useAppContext()
        return (
            <div data-testid="authenticated-shell" data-token={token}>
                <button type="button" onClick={() => void api.getSessions().then(routerMocks.sessionsLoaded, routerMocks.sessionsFailed)}>
                    Fetch Sessions
                </button>
                <button type="button" onClick={() => void api.sendMessage('example', 'draft').catch(routerMocks.sendFailed)}>
                    Send Draft
                </button>
            </div>
        )
    },
    useLocation: ({ select }: { select: (loc: { pathname: string }) => unknown }) =>
        select({ pathname: routerMocks.pathname }),
    useMatchRoute: () => () => false,
    useNavigate: () => vi.fn(),
    useRouter: () => ({
        history: {
            location: {
                pathname: routerMocks.pathname,
                search: routerMocks.search,
                hash: '',
                state: {}
            },
            replace: routerMocks.replace
        }
    })
}))

vi.mock('@/hooks/useSSE', () => ({
    useSSE: () => ({ subscriptionId: null })
}))

vi.mock('@/hooks/usePushNotifications', () => ({
    usePushNotifications: () => ({
        isSupported: false,
        permission: 'default',
        requestPermission: vi.fn(),
        subscribe: vi.fn()
    })
}))

vi.mock('@/hooks/useVisibilityReporter', () => ({
    useVisibilityReporter: () => {}
}))

vi.mock('@/lib/passkey', () => ({
    isPasskeySupported: () => true,
    isPasskeyCancelled: () => false,
    signInWithPasskey: vi.fn(async () => 'pk-session')
}))

const identitySwitchMocks = vi.hoisted(() => ({ reload: vi.fn() }))
vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: identitySwitchMocks.reload }
})

vi.mock('@/components/InstallPrompt', () => ({
    InstallPrompt: () => null
}))

vi.mock('@/components/PwaUpdateBanner', () => ({
    PwaUpdateBanner: () => null,
    PwaUpdateBannerWithStatusOffset: () => null
}))

import { App } from './App'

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

function renderApp(queryClient: QueryClient) {
    return render(
        <I18nProvider>
            <QueryClientProvider client={queryClient}>
                <App />
            </QueryClientProvider>
        </I18nProvider>
    )
}

describe('App — Cloudflare Access authentication & revocation flows', () => {
    let originalServiceWorkerDescriptor: PropertyDescriptor | undefined

    beforeEach(() => {
        originalServiceWorkerDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        routerMocks.replace.mockReset()
        routerMocks.sendFailed.mockReset()
        routerMocks.sessionsLoaded.mockReset()
        routerMocks.sessionsFailed.mockReset()
        identitySwitchMocks.reload.mockReset()
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
        if (originalServiceWorkerDescriptor) {
            Object.defineProperty(navigator, 'serviceWorker', originalServiceWorkerDescriptor)
        } else {
            Reflect.deleteProperty(navigator, 'serviceWorker')
        }
    })

    it.each(['signed out', 'signed in as another account'])('refreshes an Access redirect when another tab is %s', async (otherTab) => {
        const tokenFor = (account: string) => fakeJwt({
            uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
            cfAccessSub: account, cfAccessEmail: `${account}@example.com`,
            exp: Math.floor(Date.now() / 1000) + 3600
        })
        const alice = tokenFor('alice')
        const bob = tokenFor('bob')
        const opaqueRedirect = new Response(null)
        Object.defineProperty(opaqueRedirect, 'type', { value: 'opaqueredirect' })
        let sessionChanged = false
        const exchange = vi.fn()
        const protectedRequest = vi.fn()
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) {
                exchange()
                if (sessionChanged && otherTab === 'signed out') return opaqueRedirect
                return jsonResponse({ token: sessionChanged ? bob : alice, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/sessions') && sessionChanged) {
                protectedRequest(new Headers(init?.headers).get('authorization'))
                if (init?.redirect === 'manual') return opaqueRedirect
                throw new TypeError('Cloudflare sign-in redirect could not be followed')
            }
            return jsonResponse({ sessions: [] })
        }))
        renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
        const fetchSessions = await screen.findByRole('button', { name: 'Fetch Sessions' })

        sessionChanged = true
        await act(async () => { fetchSessions.click() })

        expect(exchange).toHaveBeenCalledTimes(2)
        expect(protectedRequest.mock.calls).toEqual([[`Bearer ${alice}`], [`Bearer ${alice}`]])
        if (otherTab === 'signed out') {
            expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
            expect(screen.getByRole('button', { name: 'Sign in with Cloudflare Access' })).toBeInTheDocument()
        } else {
            expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1)
            expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
        }
    })

    it('offers the generic sign-in action, not Cloudflare controls, when discovery is redirected without a capability answer', async () => {
        const opaqueRedirect = new Response(null)
        Object.defineProperty(opaqueRedirect, 'type', { value: 'opaqueredirect' })
        const exchange = vi.fn()
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return opaqueRedirect
            if (url.endsWith('/api/auth/cloudflare')) exchange()
            return jsonResponse({ sessions: [] })
        }))

        renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))

        expect(await screen.findByRole('button', { name: 'Open hub.test' })).toBeInTheDocument()
        expect(screen.getByText('Request was redirected')).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Sign in with Cloudflare Access' })).not.toBeInTheDocument()
        expect(exchange).not.toHaveBeenCalled()
    })

    it('exits authenticated shell to Cloudflare sign-in prompt on mid-session 403 Access denied', async () => {
        const exp = Math.floor(Date.now() / 1000) + 3600
        const aliceJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp
        })

        let revoked = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) {
                return jsonResponse({ cloudflareAccess: true })
            }
            if (url.endsWith('/api/auth/cloudflare')) {
                if (revoked) {
                    return jsonResponse({ error: 'Access denied' }, 403)
                }
                return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/health')) {
                return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            }
            if (url.endsWith('/api/sessions')) {
                if (revoked) {
                    return jsonResponse({ error: 'Access denied' }, 403)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)

        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toBeInTheDocument())

        revoked = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })

        await waitFor(() => {
            expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
            const switchAccount = screen.getByRole('link', { name: 'Use a different account' })
            const logoutUrl = new URL((switchAccount as HTMLAnchorElement).href)
            expect(logoutUrl.origin).toBe(window.location.origin)
            expect(logoutUrl.pathname).toBe('/cdn-cgi/access/logout')
            const returnUrl = new URL(logoutUrl.searchParams.get('returnTo')!)
            expect(returnUrl.origin).toBe(window.location.origin)
            expect(returnUrl.pathname).toBe(window.location.pathname)
            expect(returnUrl.searchParams.has('cf_reauth')).toBe(true)
            expect(screen.getByText(/Sign out of Cloudflare Access, then sign in/)).toBeInTheDocument()
            expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
            expect(screen.getByRole('button', { name: 'Use access token instead' })).toBeInTheDocument()
        })
        expect(screen.queryByPlaceholderText('Access token')).not.toBeInTheDocument()
    })

    it('refuses to send a draft if its settings probe refreshes to a different account in the same namespace', async () => {
        const tokenFor = (account: string) => fakeJwt({
            uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
            cfAccessSub: account, cfAccessEmail: `${account}@example.com`,
            exp: Math.floor(Date.now() / 1000) + 3600
        })
        const alice = tokenFor('alice')
        const bob = tokenFor('bob')
        let activeToken = alice
        const sendDraft = vi.fn()
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) {
                return jsonResponse({ token: activeToken, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/hub-settings')) {
                activeToken = bob
                return jsonResponse({ error: 'Access denied' }, 403)
            }
            if (url.endsWith('/api/sessions/example/messages') && init?.method === 'POST') sendDraft()
            return jsonResponse({ sessions: [] })
        }))
        renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
        const draftButton = await screen.findByRole('button', { name: 'Send Draft' })

        await act(async () => { draftButton.click() })

        expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1)
        expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
        expect(sendDraft).not.toHaveBeenCalled()
        expect(routerMocks.sendFailed).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }))
    })

    it('keeps same-identity caches, leaves the outgoing document alone on a switch, and clears on the next boot', async () => {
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
        const bobJwt = fakeJwt({
            uid: 1,
            ns: 'work',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'bob-sub',
            cfAccessEmail: 'bob@example.com',
            exp: exp + 1200
        })

        const deleteCache = vi.fn(async () => true)
        vi.stubGlobal('caches', { delete: deleteCache })
        const swPostMessage = vi.fn()
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                controller: { postMessage: swPostMessage },
                register: vi.fn(async () => ({
                    update: vi.fn(async () => {}),
                    addEventListener: vi.fn(),
                    removeEventListener: vi.fn()
                })),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn()
            }
        })

        let activeJwt = aliceJwt1
        let rejectNextSessions = false
        let sessionsOffline = false
        // The pre-partition worker ignores cache-clear messages and falls back by full URL.
        const legacyCache = new Map([
            ['http://hub.test/api/sessions', { sessions: [{ id: 'alice-session' }] }]
        ])
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) {
                return jsonResponse({ cloudflareAccess: true })
            }
            if (url.endsWith('/api/auth/cloudflare')) {
                return jsonResponse({ token: activeJwt, user: { id: 1, firstName: 'Web User' } })
            }
            // The simulated next boot signs in from the stored access token.
            if (url.endsWith('/api/auth')) {
                return jsonResponse({ token: activeJwt, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/health')) {
                return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            }
            if (new URL(url).pathname === '/api/sessions') {
                if (rejectNextSessions) {
                    rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                if (sessionsOffline) {
                    const cached = legacyCache.get(url)
                    if (cached) return jsonResponse(cached)
                    throw new TypeError('Network request failed')
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)

        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceJwt1))
        // The first boot commits Alice as the marker owner and drops whatever
        // transient stores a previous document left behind.
        await waitFor(() => expect(swPostMessage).toHaveBeenCalledWith({ type: 'CLEAR_API_CACHES' }))
        const clearCallsAfterBoot = swPostMessage.mock.calls.filter(
            ([message]) => (message as { type?: string }).type === 'CLEAR_API_CACHES'
        ).length

        // Populate React Query caches and message-window cache for Alice.
        queryClient.setQueryData(['machines'], [{ id: 'alice-machine' }])
        queryClient.setQueryData(['usage', 'summary'], { totalTokens: 1234 })
        queryClient.setQueryData(['storage'], { bytes: 999 })
        ingestIncomingMessages('alice-session', [{
            id: 'msg-1',
            seq: 1,
            localId: null,
            createdAt: 1_000,
            content: { role: 'user', content: { type: 'text', text: 'secret prompt' } }
        } as never])
        sessionStorage.setItem('hapi:message-window:v2:alice-persisted', JSON.stringify({ messages: [{ id: 'p1' }] }))

        // Same-identity refresh (Alice -> Alice): caches must remain intact.
        activeJwt = aliceJwt2
        rejectNextSessions = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceJwt2))
        expect(queryClient.getQueryData(['machines'])).toEqual([{ id: 'alice-machine' }])
        expect(queryClient.getQueryData(['usage', 'summary'])).toEqual({ totalTokens: 1234 })
        expect(getMessageWindowState('alice-session').messages).toHaveLength(1)
        expect(deleteCache).not.toHaveBeenCalled()
        expect(swPostMessage.mock.calls.filter(
            ([message]) => (message as { type?: string }).type === 'CLEAR_API_CACHES'
        )).toHaveLength(clearCallsAfterBoot)

        // Silent identity switch (Alice -> Bob): the outgoing document retires
        // its authenticated shell; the reload carries the switch and the next boot clears.
        activeJwt = bobJwt
        rejectNextSessions = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })
        await waitFor(() => expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1))
        expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
        expect(queryClient.getQueryData(['machines'])).toEqual([{ id: 'alice-machine' }])
        expect(getMessageWindowState('alice-session').messages).toHaveLength(1)
        expect(swPostMessage.mock.calls.filter(
            ([message]) => (message as { type?: string }).type === 'CLEAR_API_CACHES'
        )).toHaveLength(clearCallsAfterBoot)

        // The boot after the reload sees Bob under Alice's marker and clears.
        cleanup()
        localStorage.setItem(`hapi_access_token::http://hub.test`, bobJwt)
        renderApp(queryClient)
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', bobJwt))
        expect(queryClient.getQueryData(['machines'])).toBeUndefined()
        expect(queryClient.getQueryData(['usage', 'summary'])).toBeUndefined()
        expect(queryClient.getQueryData(['storage'])).toBeUndefined()
        expect(getMessageWindowState('alice-session').messages).toEqual([])
        expect(sessionStorage.getItem('hapi:message-window:v2:alice-persisted')).toBeNull()
        expect(deleteCache).not.toHaveBeenCalled()
        expect(swPostMessage.mock.calls.filter(
            ([message]) => (message as { type?: string }).type === 'CLEAR_API_CACHES'
        )).toHaveLength(clearCallsAfterBoot + 1)

        sessionsOffline = true
        routerMocks.sessionsLoaded.mockClear()
        routerMocks.sessionsFailed.mockClear()
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })
        expect(routerMocks.sessionsLoaded).not.toHaveBeenCalled()
        expect(routerMocks.sessionsFailed).toHaveBeenCalledWith(expect.any(TypeError))
    })

    it('posts the push audience to the service worker on sign-in, identity switch, and sign-out', async () => {
        const exp = Math.floor(Date.now() / 1000) + 3600
        const aliceJwt = fakeJwt({
            uid: 1,
            ns: 'default',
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
            exp: exp + 600
        })

        const swPostMessage = vi.fn()
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                controller: { postMessage: swPostMessage },
                register: vi.fn(async () => ({
                    update: vi.fn(async () => {}),
                    addEventListener: vi.fn(),
                    removeEventListener: vi.fn()
                })),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn()
            }
        })

        let activeJwt = aliceJwt
        let rejectNextSessions = false
        let revoked = false
        vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
            // The sessions/machines GETs carry a legacy-cache-bypass query
            // param while a controller is stubbed, so match on the pathname.
            const path = new URL(String(url), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                if (revoked) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ token: activeJwt, user: { id: 1, firstName: 'Web User' } })
            }
            if (path === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            if (path === '/api/sessions') {
                if (rejectNextSessions) {
                    rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceJwt))
        // The audience post happens in an effect that can land a tick after the
        // token commits, so each expectation polls instead of asserting once.
        await waitFor(() => expect(swPostMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'push-audience',
            audience: { ns: 'default', sub: 'alice-sub' }
        })))

        // Identity switch: the outgoing tab retires and requests reload without
        // overwriting the shared audience before the next boot records Bob.
        activeJwt = bobJwt
        rejectNextSessions = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })
        await waitFor(() => expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1))
        expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
        expect(swPostMessage).not.toHaveBeenCalledWith(expect.objectContaining({
            type: 'push-audience',
            audience: { ns: 'work', sub: 'bob-sub' }
        }))

        // Reboot as Bob, then sign out: the worker must forget the audience.
        cleanup()
        renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', bobJwt))
        const callsBeforeSignOut = swPostMessage.mock.calls.length
        revoked = true
        rejectNextSessions = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })
        await waitFor(() => expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument())
        await waitFor(() => {
            const signOutCalls = swPostMessage.mock.calls.slice(callsBeforeSignOut)
            expect(signOutCalls).toContainEqual([expect.objectContaining({
                type: 'push-audience',
                audience: null
            })])
        })
    })

    it('posts the new identity audience on the boot after an identity switch', async () => {
        const exp = Math.floor(Date.now() / 1000) + 3600
        const aliceJwt = fakeJwt({
            uid: 1,
            ns: 'default',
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
            exp: exp + 600
        })

        const swPostMessage = vi.fn()
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                controller: { postMessage: swPostMessage },
                register: vi.fn(async () => ({
                    update: vi.fn(async () => {}),
                    addEventListener: vi.fn(),
                    removeEventListener: vi.fn()
                })),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn()
            }
        })

        let activeJwt = aliceJwt
        let rejectNextSessions = false
        vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
            const path = new URL(String(url), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ token: activeJwt, user: { id: 1, firstName: 'Web User' } })
            if (path === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            if (path === '/api/sessions') {
                if (rejectNextSessions) {
                    rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceJwt))
        await waitFor(() => expect(swPostMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'push-audience',
            audience: { ns: 'default', sub: 'alice-sub' }
        })))

        activeJwt = bobJwt
        rejectNextSessions = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })
        await waitFor(() => expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1))

        cleanup()
        sessionStorage.clear()
        swPostMessage.mockClear()
        renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', bobJwt))

        await waitFor(() => expect(swPostMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'push-audience',
            audience: { ns: 'work', sub: 'bob-sub' }
        })))
    })

    it('clears user caches when Access rejection falls back to token sign-in in another namespace', async () => {
        const exp = Math.floor(Date.now() / 1000) + 3600
        const aliceCfJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp
        })
        const otherNsTokenJwt = fakeJwt({
            uid: 1,
            ns: 'other',
            authMethod: 'accessToken',
            exp: exp + 3600
        })

        let accessRejected = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ token: aliceCfJwt, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/auth')) return jsonResponse({ token: otherNsTokenJwt, user: { id: 1, firstName: 'Web User' } })
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            if (url.endsWith('/api/sessions')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceCfJwt))

        queryClient.setQueryData(['machines'], [{ id: 'alice-machine' }])
        ingestIncomingMessages('alice-session', [{
            id: 'msg-1',
            seq: 1,
            localId: null,
            createdAt: 1_000,
            content: { role: 'user', content: { type: 'text', text: 'secret prompt' } }
        } as never])

        accessRejected = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })

        await waitFor(() => expect(screen.getByRole('link', { name: 'Use a different account' })).toBeInTheDocument())
        fireEvent.click(screen.getByRole('button', { name: 'Use access token instead' }))
        fireEvent.change(screen.getByPlaceholderText('Access token'), { target: { value: 'cli-token-other' } })
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))
        })

        await waitFor(() => expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1))
        // A different namespace is a different identity: the document retires
        // and reloads instead of exposing the replacement session, and the next
        // boot drops the old stores.
        expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
        expect(queryClient.getQueryData(['machines'])).toEqual([{ id: 'alice-machine' }])

        cleanup()
        localStorage.setItem('hapi_access_token::http://hub.test', otherNsTokenJwt)
        renderApp(queryClient)
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', otherNsTokenJwt))
        expect(queryClient.getQueryData(['machines'])).toBeUndefined()
        expect(getMessageWindowState('alice-session').messages).toEqual([])
    })

    it('reloads and clears on Access rejection fallback to token sign-in in the same namespace', async () => {
        const exp = Math.floor(Date.now() / 1000) + 3600
        const aliceCfJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp
        })
        const sameNsTokenJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'accessToken',
            exp: exp + 3600
        })

        let accessRejected = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ token: aliceCfJwt, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/auth')) return jsonResponse({ token: sameNsTokenJwt, user: { id: 1, firstName: 'Web User' } })
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            if (url.endsWith('/api/sessions')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceCfJwt))

        queryClient.setQueryData(['machines'], [{ id: 'alice-machine' }])
        ingestIncomingMessages('alice-session', [{
            id: 'msg-1',
            seq: 1,
            localId: null,
            createdAt: 1_000,
            content: { role: 'user', content: { type: 'text', text: 'keep me' } }
        } as never])

        accessRejected = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })

        await waitFor(() => expect(screen.getByRole('link', { name: 'Use a different account' })).toBeInTheDocument())
        fireEvent.click(screen.getByRole('button', { name: 'Use access token instead' }))
        fireEvent.change(screen.getByPlaceholderText('Access token'), { target: { value: 'cli-token-same' } })
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Sign In' }))
        })

        await waitFor(() => expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1))
        expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
        expect(queryClient.getQueryData(['machines'])).toEqual([{ id: 'alice-machine' }])

        cleanup()
        localStorage.setItem('hapi_access_token::http://hub.test', sameNsTokenJwt)
        renderApp(queryClient)
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', sameNsTokenJwt))
        expect(queryClient.getQueryData(['machines'])).toBeUndefined()
        expect(getMessageWindowState('alice-session').messages).toEqual([])
    })

    it('keeps transient stores when the same identity signs in again after a proven sign-out', async () => {
        const exp = Math.floor(Date.now() / 1000) + 3600
        const aliceCfJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp
        })

        let accessRejected = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ token: aliceCfJwt, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            if (url.endsWith('/api/sessions')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceCfJwt))

        queryClient.setQueryData(['machines'], [{ id: 'alice-machine' }])
        ingestIncomingMessages('alice-session', [{
            id: 'msg-1',
            seq: 1,
            localId: null,
            createdAt: 1_000,
            content: { role: 'user', content: { type: 'text', text: 'keep me' } }
        } as never])

        accessRejected = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })

        await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument())

        accessRejected = false
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        })

        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceCfJwt))
        expect(identitySwitchMocks.reload).not.toHaveBeenCalled()
        expect(queryClient.getQueryData(['machines'])).toEqual([{ id: 'alice-machine' }])
        expect(getMessageWindowState('alice-session').messages).toHaveLength(1)
    })

    it('shows the passkey button after a 403 Access fallback', async () => {
        const exp = Math.floor(Date.now() / 1000) + 3600
        const aliceCfJwt = fakeJwt({
            uid: 1,
            ns: 'default',
            authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice-sub',
            cfAccessEmail: 'alice@example.com',
            exp
        })

        let accessRejected = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ token: aliceCfJwt, user: { id: 1, firstName: 'Web User' } })
            }
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            if (url.endsWith('/api/sessions')) {
                if (accessRejected) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)
        await waitFor(() => expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', aliceCfJwt))

        accessRejected = true
        await act(async () => {
            screen.getByRole('button', { name: 'Fetch Sessions' }).click()
        })

        await waitFor(() => expect(screen.getByRole('link', { name: 'Use a different account' })).toBeInTheDocument())
        fireEvent.click(screen.getByRole('button', { name: 'Use access token instead' }))
        expect(screen.getByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument()
    })

    it('routes a 503 Access exchange to the Cloudflare sign-in options', async () => {
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) return jsonResponse({ error: 'Authentication service unavailable' }, 503)
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)

        // The Cloudflare prompt (not the generic reconnect prompt) keeps every
        // recovery control reachable: re-auth, retry, token, passkey.
        await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with Cloudflare Access' })).toBeInTheDocument())
        expect(screen.queryByRole('link', { name: 'Use a different account' })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Use access token instead' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Retry now' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Sign out and choose hub' })).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Use access token instead' }))
        expect(screen.getByPlaceholderText('Access token')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument()
    })

    it('keeps the Cloudflare sign-in options after a 502 exchange', async () => {
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) return jsonResponse({ error: 'Bad Gateway' }, 502)
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false } }
        })
        renderApp(queryClient)

        // A transient gateway failure during the exchange still offers every
        // recovery control instead of the generic reconnect prompt.
        await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in with Cloudflare Access' })).toBeInTheDocument())
        expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Use access token instead' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Retry now' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Sign out and choose hub' })).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Use access token instead' }))
        expect(screen.getByPlaceholderText('Access token')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument()
    })

    it('keeps the Cloudflare sign-in options when the initial exchange times out', async () => {
        vi.useFakeTimers()
        try {
            vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
                const url = String(input)
                if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
                if (url.endsWith('/api/auth/cloudflare')) {
                    return new Promise<Response>((_resolve, reject) => {
                        init?.signal?.addEventListener('abort', () => {
                            reject(new DOMException('The operation was aborted.', 'AbortError'))
                        })
                    })
                }
                return jsonResponse({ error: 'Not Found' }, 404)
            }))
            renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))

            // Let discovery settle before the exchange's auth timeout runs.
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            // The 15s authentication timeout aborts the stalled exchange.
            await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })

            expect(screen.getByRole('button', { name: 'Sign in with Cloudflare Access' })).toBeInTheDocument()
            expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
            expect(screen.getByRole('button', { name: 'Use access token instead' })).toBeInTheDocument()
            expect(screen.queryByRole('button', { name: 'Retry now' })).not.toBeInTheDocument()
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('recovers automatically when the Access exchange succeeds after a 502', async () => {
        vi.useFakeTimers()
        try {
            let exchangeCalls = 0
            const exp = Math.floor(Date.now() / 1000) + 3600
            const aliceJwt = fakeJwt({
                uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
                cfAccessSub: 'alice-sub', cfAccessEmail: 'alice@example.com', exp
            })
            vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
                const url = String(input)
                if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
                if (url.endsWith('/api/auth/cloudflare')) {
                    exchangeCalls += 1
                    if (exchangeCalls === 1) return jsonResponse({ error: 'Bad Gateway' }, 502)
                    return jsonResponse({ token: aliceJwt, user: { id: 1, firstName: 'Web User' } })
                }
                if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
                return jsonResponse({ error: 'Not Found' }, 404)
            }))
            renderApp(new QueryClient({ defaultOptions: { queries: { retry: false } } }))

            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(exchangeCalls).toBe(1)
            expect(screen.getByRole('button', { name: 'Sign in with Cloudflare Access' })).toBeInTheDocument()

            // The scheduled automatic retry exchanges again and succeeds.
            await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
            expect(exchangeCalls).toBe(2)
            expect(screen.getByTestId('authenticated-shell')).toBeInTheDocument()
            expect(screen.queryByRole('button', { name: 'Sign in with Cloudflare Access' })).not.toBeInTheDocument()

            // The recovered session schedules its next exchange by expiry: no loop.
            await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
            expect(exchangeCalls).toBe(2)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })
})
