// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { readLastIdentityKey, writeIdentitySwitchSignal, writeLastIdentityKey } from '@/lib/identity-switch'

const reloadMocks = vi.hoisted(() => ({ reload: vi.fn() }))
const audienceMocks = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('@/lib/pushAudience', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/pushAudience')>()
    return { ...actual, postPushAudience: audienceMocks.post }
})

vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: reloadMocks.reload }
})

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { token, api } = useAppContext()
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

import { App } from './App'

const HUB = 'http://hub.test'

function jwt(claims: Record<string, unknown>): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ ...claims, exp: Math.floor(Date.now() / 1000) + 3600 })}.signature`
}

const TELEGRAM_TOKEN = jwt({ uid: 7, ns: 'default' })
const ACCESS_TOKEN = jwt({
    uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
    cfAccessSub: 'alice-sub', cfAccessEmail: 'alice@example.com'
})

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

type TabKind = 'telegram' | 'access'
type Tab = { kind: TabKind; unmount: () => void; container: HTMLElement }

const state = { denied: false, rejectNextSessions: false }

describe('App - sibling tabs that authenticate with different credentials', () => {
    const tabs: Tab[] = []

    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        reloadMocks.reload.mockReset()
        audienceMocks.post.mockReset()
        state.denied = false
        state.rejectNextSessions = false
        tabs.length = 0
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                if (state.denied) return jsonResponse({ error: 'Access denied' }, 403)
                return jsonResponse({ token: ACCESS_TOKEN, user: { id: 1, firstName: 'Web User' } })
            }
            if (path === '/api/auth') return jsonResponse({ token: TELEGRAM_TOKEN, user: { id: 7, firstName: 'Telegram User' } })
            if (path === '/api/sessions') {
                if (state.rejectNextSessions) {
                    state.rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            if (path === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }))
    })

    afterEach(() => {
        cleanup()
        window.history.replaceState(null, '', '/')
        vi.unstubAllGlobals()
    })

    // One document boot of a tab: the launch URL decides the credential, the
    // way a Telegram launch carries initData and a plain tab uses Access.
    async function boot(kind: TabKind): Promise<Tab> {
        window.history.replaceState(null, '', kind === 'telegram' ? '/?initData=tg-init-data' : '/')
        const container = document.createElement('div')
        document.body.appendChild(container)
        const view = render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient()}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
            { container },
        )
        const tab = { kind, container, unmount: () => { view.unmount(); container.remove() } }
        tabs.push(tab)
        await waitFor(() => expect(container.querySelector('[data-testid="shell"]')).not.toBeNull())
        return tab
    }

    async function deliverStorageChange() {
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: `hapi:last-identity:${HUB}`,
                newValue: localStorage.getItem(`hapi:last-identity:${HUB}`),
                storageArea: localStorage,
            }))
            window.dispatchEvent(new Event('focus'))
        })
    }

    it('does not reload either tab across repeated boots when a Telegram tab and an Access tab coexist', async () => {
        let access = await boot('access')
        let telegram = await boot('telegram')

        // Each cycle replays what the browser does on a reload: the tab that
        // asked for one is replaced by a fresh boot of the same credential.
        for (let cycle = 0; cycle < 3; cycle += 1) {
            await deliverStorageChange()
            for (const tab of [access, telegram]) {
                if (!tab.container.querySelector('[data-testid="shell"]')) {
                    tab.unmount()
                    const rebooted = await boot(tab.kind)
                    if (tab.kind === 'access') access = rebooted
                    else telegram = rebooted
                }
            }
        }

        expect(reloadMocks.reload).not.toHaveBeenCalled()
        expect(access.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', ACCESS_TOKEN)
        expect(telegram.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', TELEGRAM_TOKEN)
        expect(readLastIdentityKey(HUB)).not.toBeUndefined()
    })

    it('still retires a Telegram tab when its own identity is explicitly revoked', async () => {
        await boot('telegram')
        const outgoing = readLastIdentityKey(HUB)
        expect(typeof outgoing).toBe('string')

        writeLastIdentityKey(HUB, null)
        writeIdentitySwitchSignal(HUB, outgoing as string, null)
        await deliverStorageChange()

        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
    })

    it('retires a sibling Access tab on a Hub denial while a Telegram tab owns the shared marker', async () => {
        const accessA = await boot('access')
        const accessB = await boot('access')
        const telegram = await boot('telegram')
        const telegramMarker = readLastIdentityKey(HUB)
        expect(typeof telegramMarker).toBe('string')
        await deliverStorageChange()
        expect(reloadMocks.reload).not.toHaveBeenCalled()
        audienceMocks.post.mockClear()

        state.denied = true
        state.rejectNextSessions = true
        await act(async () => {
            accessA.container.querySelector<HTMLButtonElement>('button')!.click()
        })
        await waitFor(() => expect(accessA.container.querySelector('[data-testid="shell"]')).toBeNull())
        await deliverStorageChange()

        // The other Access tab holds the outgoing account and must retire.
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        // The Telegram tab and the shared state it owns are untouched.
        expect(telegram.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', TELEGRAM_TOKEN)
        expect(readLastIdentityKey(HUB)).toBe(telegramMarker)
        expect(audienceMocks.post.mock.calls.some(([audience]) => audience === null)).toBe(false)
        expect(accessB.container.querySelector('[data-testid="shell"]')).toBeNull()
    })
})
