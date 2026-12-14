// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'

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

const pushMock = vi.hoisted(() => ({
    subscribe: vi.fn(),
    terminal: vi.fn(() => false),
    permission: 'granted' as NotificationPermission,
    isSupported: true
}))

vi.mock('@/hooks/usePushNotifications', () => ({
    usePushNotifications: () => ({
        isSupported: pushMock.isSupported,
        permission: pushMock.permission,
        requestPermission: vi.fn(),
        subscribe: pushMock.subscribe,
        lastSubscribeFailedTerminally: pushMock.terminal
    }),
    pushNotificationsDisabled: () => false
}))

vi.mock('@/hooks/useVisibilityReporter', () => ({
    useVisibilityReporter: () => {}
}))

vi.mock('@/lib/passkey', () => ({
    isPasskeySupported: () => true,
    isPasskeyCancelled: () => false,
    signInWithPasskey: vi.fn(async () => 'pk-session')
}))

vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: vi.fn() }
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

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((r) => { resolve = r })
    return { promise, resolve }
}

function tokenFor(account: 'alice' | 'bob'): string {
    return fakeJwt({
        uid: 1,
        ns: account === 'alice' ? 'default' : 'work',
        authMethod: 'cloudflareAccess',
        cfAccessSub: account,
        cfAccessEmail: `${account}@example.com`,
        exp: Math.floor(Date.now() / 1000) + 3600
    })
}

function renderApp() {
    return render(
        <I18nProvider>
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <App />
            </QueryClientProvider>
        </I18nProvider>
    )
}

describe('App — push enrollment retry schedule', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        routerMocks.replace.mockReset()
        routerMocks.sendFailed.mockReset()
        routerMocks.sessionsLoaded.mockReset()
        routerMocks.sessionsFailed.mockReset()
        pushMock.subscribe.mockReset()
        pushMock.terminal.mockReset()
        pushMock.terminal.mockReturnValue(false)
        pushMock.permission = 'granted'
        pushMock.isSupported = true
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn()
        })))
        vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn() })
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    function stubHubFetch(handler: (url: string, init?: RequestInit) => Promise<Response>): void {
        vi.stubGlobal('fetch', vi.fn(handler))
    }

    function cloudflareHubFetch(): (url: string, init?: RequestInit) => Promise<Response> {
        return async (url) => {
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) return jsonResponse({ token: tokenFor('alice'), user: { id: 1, firstName: 'Web User' } })
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }
    }

    function refreshableHubFetch(
        currentAccount: () => 'alice' | 'bob',
        state: { rejectNextSessions: boolean }
    ): (url: string) => Promise<Response> {
        return async (url) => {
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) return jsonResponse({ token: tokenFor(currentAccount()), user: { id: 1, firstName: 'Web User' } })
            if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            if (url.endsWith('/api/sessions')) {
                if (state.rejectNextSessions) {
                    state.rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            return jsonResponse({ error: 'Not Found' }, 404)
        }
    }

    it('stops the schedule once an enrollment attempt succeeds', async () => {
        vi.useFakeTimers()
        try {
            stubHubFetch(cloudflareHubFetch())
            pushMock.subscribe
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(true)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            // The successful attempt retires the schedule: no further calls.
            await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('cancels the previous identity schedule on a switch and the new identity starts its own', async () => {
        vi.useFakeTimers()
        try {
            let activeAccount: 'alice' | 'bob' = 'alice'
            let rejectNextSessions = false
            stubHubFetch(async (url) => {
                if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
                if (url.endsWith('/api/auth/cloudflare')) return jsonResponse({ token: tokenFor(activeAccount), user: { id: 1, firstName: 'Web User' } })
                if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
                if (url.endsWith('/api/sessions')) {
                    if (rejectNextSessions) {
                        rejectNextSessions = false
                        return jsonResponse({ error: 'Invalid token' }, 401)
                    }
                    return jsonResponse({ sessions: [] })
                }
                return jsonResponse({ error: 'Not Found' }, 404)
            })
            pushMock.subscribe.mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', tokenFor('alice'))
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            // Switch one second into Alice's backoff: outgoing tab retires and cancels Alice's schedule.
            await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
            activeAccount = 'bob'
            rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            // Alice's cancelled backoff would have fired at t=2s.
            await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            // After the reload completes, Bob starts his own enrollment cycle.
            cleanup()
            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', tokenFor('bob'))
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            // Bob's own retry fires two seconds after his first attempt.
            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('does not retry while signed out and starts fresh after sign-in', async () => {
        vi.useFakeTimers()
        try {
            let revoked = false
            let rejectNextSessions = false
            stubHubFetch(async (url) => {
                if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
                if (url.endsWith('/api/auth/cloudflare')) {
                    if (revoked) return jsonResponse({ error: 'Access denied' }, 403)
                    return jsonResponse({ token: tokenFor('alice'), user: { id: 1, firstName: 'Web User' } })
                }
                if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
                if (url.endsWith('/api/sessions')) {
                    if (rejectNextSessions) {
                        rejectNextSessions = false
                        return jsonResponse({ error: 'Invalid token' }, 401)
                    }
                    return jsonResponse({ sessions: [] })
                }
                return jsonResponse({ error: 'Not Found' }, 404)
            })
            pushMock.subscribe.mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            // Revoke mid-backoff: the token is lost, the shell unmounts, and
            // the pending retry must not fire while signed out.
            revoked = true
            rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()

            await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            // Signing in again starts a fresh bounded cycle.
            revoked = false
            await act(async () => { screen.getByRole('button', { name: 'Retry' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.getByTestId('authenticated-shell')).toBeInTheDocument()
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('stops the schedule when notification permission is revoked', async () => {
        vi.useFakeTimers()
        try {
            stubHubFetch(cloudflareHubFetch())
            pushMock.subscribe.mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            ;(globalThis.Notification as { permission: string }).permission = 'denied'
            await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('resumes the retry cycle after a same-identity token refresh', async () => {
        vi.useFakeTimers()
        try {
            let rejectNextSessions = false
            stubHubFetch(async (url) => {
                if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
                if (url.endsWith('/api/auth/cloudflare')) return jsonResponse({ token: tokenFor('alice'), user: { id: 1, firstName: 'Web User' } })
                if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
                if (url.endsWith('/api/sessions')) {
                    if (rejectNextSessions) {
                        rejectNextSessions = false
                        return jsonResponse({ error: 'Invalid token' }, 401)
                    }
                    return jsonResponse({ sessions: [] })
                }
                return jsonResponse({ error: 'Not Found' }, 404)
            })
            pushMock.subscribe
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(false)
                .mockResolvedValueOnce(true)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            // A same-identity refresh mid-backoff replaces the token without
            // an identity switch; the interrupted cycle must keep retrying.
            await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
            rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', tokenFor('alice'))
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            // The successful attempt retires the schedule.
            await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('does not retry a registration the hub reported as superseded', async () => {
        vi.useFakeTimers()
        try {
            stubHubFetch(cloudflareHubFetch())
            pushMock.subscribe.mockResolvedValue(false)
            pushMock.terminal.mockReturnValue(true)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('gives up after the bounded attempt count with growing delays', async () => {
        vi.useFakeTimers()
        try {
            stubHubFetch(cloudflareHubFetch())
            pushMock.subscribe.mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(4)

            await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(5)

            // The cap holds: no attempt beyond the fifth.
            await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(5)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('keeps the attempt cap across a same-identity token refresh', async () => {
        vi.useFakeTimers()
        try {
            const hub = { rejectNextSessions: false }
            stubHubFetch(refreshableHubFetch(() => 'alice', hub))
            pushMock.subscribe.mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            // A same-identity refresh interrupts the third backoff: the cycle
            // resumes with the two attempts it has left, not a fresh five.
            hub.rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', tokenFor('alice'))
            expect(pushMock.subscribe).toHaveBeenCalledTimes(4)

            await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(5)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('ignores a stale success from an interrupted cycle', async () => {
        vi.useFakeTimers()
        try {
            const hub = { rejectNextSessions: false }
            stubHubFetch(refreshableHubFetch(() => 'alice', hub))
            const interrupted = deferred<boolean>()
            pushMock.subscribe
                .mockImplementationOnce(() => interrupted.promise)
                .mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
            hub.rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            // The interrupted attempt reports success after the resumed cycle
            // started; that result belongs to the older cycle.
            await act(async () => {
                interrupted.resolve(true)
                await Promise.resolve()
            })
            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(5)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('ignores a stale failure from an interrupted cycle', async () => {
        vi.useFakeTimers()
        try {
            const hub = { rejectNextSessions: false }
            stubHubFetch(refreshableHubFetch(() => 'alice', hub))
            const interrupted = deferred<boolean>()
            pushMock.subscribe
                .mockImplementationOnce(() => interrupted.promise)
                .mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
            hub.rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            // The interrupted attempt now fails: it must not spend another
            // attempt of the resumed cycle or schedule a second retry.
            await act(async () => {
                interrupted.resolve(false)
                await Promise.resolve()
            })
            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(5)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('an identity switch reset invalidates a cycle whose subscribe is still in flight', async () => {
        vi.useFakeTimers()
        try {
            const account = { current: 'alice' as 'alice' | 'bob' }
            const hub = { rejectNextSessions: false, holdNextTokenRefresh: false }
            const heldTokenRefresh = deferred<Response>()
            stubHubFetch(async (url) => {
                if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
                if (url.endsWith('/api/auth/cloudflare')) {
                    if (hub.holdNextTokenRefresh) {
                        hub.holdNextTokenRefresh = false
                        return heldTokenRefresh.promise
                    }
                    return jsonResponse({ token: tokenFor(account.current), user: { id: 1, firstName: 'Web User' } })
                }
                if (url.endsWith('/api/health')) return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
                if (url.endsWith('/api/sessions')) {
                    if (hub.rejectNextSessions) {
                        hub.rejectNextSessions = false
                        return jsonResponse({ error: 'Invalid token' }, 401)
                    }
                    return jsonResponse({ sessions: [] })
                }
                return jsonResponse({ error: 'Not Found' }, 404)
            })
            // Alice's first attempt fails; the second stays in flight across the switch.
            const inFlight = deferred<boolean>()
            pushMock.subscribe
                .mockResolvedValueOnce(false)
                .mockImplementationOnce(() => inFlight.promise)
                .mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            // Alice's first attempt fails and schedules the 2s backoff; it fires
            // and her second attempt goes in flight.
            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            // The identity switch starts: the 401 triggers a token refresh whose
            // response we hold, so the switch has not committed yet.
            account.current = 'bob'
            hub.rejectNextSessions = true
            hub.holdNextTokenRefresh = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })

            // The refresh lands: handleIdentityChange resets the budget while
            // Alice's second attempt is still in flight and the effect cleanup
            // has not run.
            heldTokenRefresh.resolve(jsonResponse({ token: tokenFor('bob'), user: { id: 1, firstName: 'Web User' } }))
            // Let the reset run (microtasks only; no act, so React has not
            // committed the switch and its cleanup).
            for (let i = 0; i < 20; i++) await Promise.resolve()
            // Alice's in-flight subscribe resolves only now, inside the reset
            // window: the reset must have invalidated her cycle already.
            inFlight.resolve(false)
            for (let i = 0; i < 20; i++) await Promise.resolve()
            // Alice's backoff timer would fire here if her cycle were still
            // live; the reset must have retired it before the commit.
            await vi.advanceTimersByTimeAsync(2_000)
            for (let i = 0; i < 20; i++) await Promise.resolve()
            // A cycle invalidated by the reset makes no further subscribe call;
            // one that survived would have woken on this timer and spent an
            // attempt of Bob's budget.
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            // Outgoing tab stays retired without enrolling Bob; after reload Bob runs his own full cycle.
            await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            cleanup()
            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })

            // Bob still gets his full five-attempt budget: 1 (Alice) + 1 (Alice
            // in flight) + 5 (Bob).
            expect(pushMock.subscribe).toHaveBeenCalledTimes(7)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })

    it('starts a fresh attempt budget for a new identity', async () => {
        vi.useFakeTimers()
        try {
            const account = { current: 'alice' as 'alice' | 'bob' }
            const hub = { rejectNextSessions: false }
            stubHubFetch(refreshableHubFetch(() => account.current, hub))
            pushMock.subscribe.mockResolvedValue(false)

            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(1)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(2)

            // Three attempts spend most of Alice's budget.
            await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            // Switching identities retires the outgoing tab; after reload Bob starts at one.
            account.current = 'bob'
            hub.rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.queryByTestId('authenticated-shell')).not.toBeInTheDocument()
            expect(pushMock.subscribe).toHaveBeenCalledTimes(3)

            cleanup()
            renderApp()
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(screen.getByTestId('authenticated-shell')).toHaveAttribute('data-token', tokenFor('bob'))
            expect(pushMock.subscribe).toHaveBeenCalledTimes(4)

            await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(5)

            // A same-identity refresh keeps Bob's remaining budget, so his
            // cycle still ends at five attempts instead of restarting.
            hub.rejectNextSessions = true
            await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(6)

            await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
            expect(pushMock.subscribe).toHaveBeenCalledTimes(8)
        } finally {
            vi.useRealTimers()
            vi.unstubAllGlobals()
        }
    })
})