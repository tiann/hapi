// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { writeLastIdentityKey, writeTabIdentityKey } from '@/lib/identity-switch'

vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: vi.fn() }
})

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { api, token } = useAppContext()
        return (
            <div data-testid="shell" data-token={token}>
                <button type="button" onClick={() => void api.getSessions().catch(() => {})}>Fetch Sessions</button>
            </div>
        )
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

const HUB = 'http://hub.test'
const ALICE_KEY = JSON.stringify(['cloudflareAccess', 'default', 'alice-sub', 'alice@example.com', '1'])

function fakeJwt(sub: string, ns = 'default', expOffsetSeconds = 3600): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid: 1, ns, authMethod: 'cloudflareAccess',
        cfAccessSub: `${sub}-sub`, cfAccessEmail: `${sub}@example.com`,
        exp: Math.floor(Date.now() / 1000) + expOffsetSeconds
    })}.signature`
}

const ALICE_JWT = fakeJwt('alice')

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

function stubTelegramEnvironment(): void {
    window.location.hash = '#tgWebAppVersion=1&tgWebAppPlatform=web'
}

describe('App — push audience waits for proven boot states', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        pushAudienceMocks.post.mockReset()
        window.history.replaceState(null, '', '/')
        window.location.hash = ''
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('mounts Telegram when Access discovery fails after Telegram selection but before its exchange settles', async () => {
        stubTelegramEnvironment()
        let failDiscovery!: (error: Error) => void
        let finishTelegram!: (response: Response) => void
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), HUB).pathname
            if (path === '/api/auth/methods') {
                window.history.pushState({}, '', '/?tgWebAppData=late-init-data')
                return new Promise<Response>((_, reject) => { failDiscovery = reject })
            }
            if (path === '/api/auth') return new Promise<Response>((resolve) => { finishTelegram = resolve })
            return jsonResponse({ sessions: [] })
        }))
        renderApp()
        await waitFor(() => expect(finishTelegram).toBeTypeOf('function'))
        await act(async () => { failDiscovery(new TypeError('Network request failed')) })
        const token = `header.${btoa(JSON.stringify({ uid: 2, ns: 'work', authMethod: 'telegram' }))}.signature`
        await act(async () => { finishTelegram(jsonResponse({ token, user: { id: 2, firstName: 'User' } })) })
        expect(screen.getByTestId('shell')).toHaveAttribute('data-token', token)
    })

    it('clears the audience once a delayed Telegram not_bound supersedes a failed discovery', async () => {
        stubTelegramEnvironment()
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') {
                // Discovery fails first; the delayed Telegram data arrives with
                // it and the polling fallback picks it up on its next tick.
                window.history.pushState({}, '', '/?tgWebAppData=late-init-data')
                throw new TypeError('Network request failed')
            }
            if (path === '/api/auth') return jsonResponse({ error: 'not_bound' }, 401)
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await waitFor(() => expect(pushAudienceMocks.post).toHaveBeenCalledWith(null, expect.anything()), { timeout: 5_000 })
    })

    it('does not clear a healthy audience before a stored credential is validated', async () => {
        writeLastIdentityKey(HUB, ALICE_KEY)
        localStorage.setItem(`hapi_access_token::${HUB}`, fakeJwt('bob', 'work'))

        let failAuth!: (response: Response) => void
        const pendingAuth = new Promise<Response>((resolve) => { failAuth = resolve })
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth') return pendingAuth
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        // The stored credential is only a claim while the exchange is pending,
        // so the shared audience for the marker identity must stay untouched.
        expect(pushAudienceMocks.post).not.toHaveBeenCalledWith(null)

        // The hub rejects the stored credential: still no proven identity or
        // sign-out in this document, so the audience remains intact.
        await act(async () => {
            failAuth(jsonResponse({ error: 'Invalid token' }, 401))
            await pendingAuth.catch(() => {})
        })
        await screen.findByPlaceholderText('Access token')
        expect(pushAudienceMocks.post).not.toHaveBeenCalledWith(null)
    })

    it('does not treat hub B\'s first failed exchange as a proven sign-out', async () => {
        // The boot markers already name hub A's identity, so hub A's boot
        // clears nothing; discovery stays failed on hub A, so the revocation
        // below cannot settle the audience either. The only remaining null
        // poster is a settled state on hub B.
        writeLastIdentityKey(HUB, ALICE_KEY)
        writeTabIdentityKey(HUB, ALICE_KEY)
        localStorage.setItem('hapi_access_token::http://hub-b.test', fakeJwt('bob', 'work'))
        let revoked = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = new URL(String(input), window.location.href)
            if (url.pathname === '/api/auth/methods') throw new TypeError('Network request failed')
            if (url.pathname === '/api/auth') {
                if (url.host === 'hub-b.test') return jsonResponse({ error: 'Invalid token' }, 401)
                if (revoked) return jsonResponse({ error: 'Session revoked' }, 401)
                return jsonResponse({ token: ALICE_JWT, user: { id: 1, firstName: 'Alice' } })
            }
            if (url.pathname === '/api/sessions') {
                if (revoked) return jsonResponse({ error: 'Session revoked' }, 401)
                return jsonResponse({ sessions: [] })
            }
            if (url.pathname === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        renderApp()

        // Discovery failed, so hub A's session starts from the manual login.
        fireEvent.change(await screen.findByPlaceholderText('Access token'), {
            target: { value: ALICE_JWT }
        })
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign In' })) })
        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())

        revoked = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        await screen.findByText(/Session revoked/)

        pushAudienceMocks.post.mockClear()

        // Switching to hub B runs that hub's first exchange with its stored
        // credential. Its failure proves nothing about this document, so the
        // shared audience must not be cleared.
        fireEvent.click(screen.getByRole('button', { name: /Hub \(/ }))
        fireEvent.change(await screen.findByPlaceholderText('https://hapi.example.com'), {
            target: { value: 'http://hub-b.test' }
        })
        fireEvent.click(screen.getByRole('button', { name: 'Save hub' }))

        await screen.findByText(/Invalid token/)
        await act(async () => { await Promise.resolve() })
        expect(pushAudienceMocks.post).not.toHaveBeenCalledWith(null)
    })
})
