// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => null,
    useLocation: ({ select }: { select: (loc: { pathname: string }) => unknown }) =>
        select({ pathname: '/sessions' }),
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

function fakeJwt(payload: Record<string, unknown>): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status, headers: { 'content-type': 'application/json' }
    })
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

describe('App — push audience posting is gated on settled auth', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        pushAudienceMocks.post.mockReset()
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('does not clear the service worker audience while Access discovery is pending', async () => {
        let finishExchange!: (response: Response) => void
        const exchange = new Promise<Response>((resolve) => { finishExchange = resolve })
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const url = String(input)
            if (url.endsWith('/api/auth/methods')) return jsonResponse({ cloudflareAccess: true })
            if (url.endsWith('/api/auth/cloudflare')) return exchange
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await act(async () => { await Promise.resolve() })

        expect(pushAudienceMocks.post).not.toHaveBeenCalled()

        const token = fakeJwt({
            uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
            cfAccessSub: 'alice', cfAccessEmail: 'alice@example.com',
            exp: Math.floor(Date.now() / 1000) + 3600
        })
        await act(async () => {
            finishExchange(jsonResponse({ token, user: { id: 1, firstName: 'Alice' } }))
            await exchange
        })

        expect(pushAudienceMocks.post).toHaveBeenCalledWith({ ns: 'default', sub: 'alice' }, expect.anything())
    })

    it('clears the audience once discovery settles to signed out', async () => {
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            if (String(input).endsWith('/api/auth/methods')) return jsonResponse({})
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await act(async () => { await Promise.resolve() })

        expect(pushAudienceMocks.post).toHaveBeenCalledWith(null, expect.anything())
    })
})
