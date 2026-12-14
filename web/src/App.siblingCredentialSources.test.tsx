// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { readCredentialIdentity, readLastIdentityKey, writeCredentialIdentity, writeLastIdentityKey } from '@/lib/identity-switch'

const reloadMocks = vi.hoisted(() => ({ reload: vi.fn() }))
const audienceMocks = vi.hoisted(() => ({ post: vi.fn() }))
const routerMocks = vi.hoisted(() => ({ push: vi.fn() }))
const cacheMocks = vi.hoisted(() => ({ clear: vi.fn(async () => {}) }))
vi.mock('@/lib/swCachePolicy', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/swCachePolicy')>()
    return { ...actual, clearAuthenticatedApiCaches: cacheMocks.clear }
})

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
    useRouter: () => ({ history: { location: { pathname: '/sessions', search: '', hash: '', state: {} }, replace: vi.fn(), push: routerMocks.push } })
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
const STORED_TOKEN = jwt({ uid: 3, ns: 'work' })
const ACCESS_TOKEN = jwt({
    uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
    cfAccessSub: 'alice-sub', cfAccessEmail: 'alice@example.com'
})

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

type TabKind = 'telegram' | 'access' | 'token'
type Tab = { kind: TabKind; unmount: () => void; container: HTMLElement }

type AccessAnswer = 'ok' | 'denied' | 'edge-redirect' | 'hub-401' | 'disabled' | 'gateway-400'
type MethodsAnswer = 'on' | 'off' | 'not-found' | 'empty' | 'server-error'
const state: { methods: MethodsAnswer; access: AccessAnswer; rejectNextSessions: boolean; tokenRevoked: boolean; gate: Promise<void> | null; held: number } = { methods: 'on' as MethodsAnswer, access: 'ok', rejectNextSessions: false, tokenRevoked: false, gate: null, held: 0 }

describe('App - sibling tabs that authenticate with different credentials', () => {
    const tabs: Tab[] = []

    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        reloadMocks.reload.mockReset()
        audienceMocks.post.mockReset()
        routerMocks.push.mockReset()
        state.methods = 'on'
        cacheMocks.clear.mockClear()
        state.access = 'ok'
        state.tokenRevoked = false
        state.rejectNextSessions = false
        state.gate = null
        state.held = 0
        tabs.length = 0
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') {
                if (state.methods === 'not-found') return jsonResponse({ error: 'Not Found' }, 404)
                if (state.methods === 'server-error') return jsonResponse({ error: 'Bad Gateway' }, 502)
                if (state.methods === 'empty') return jsonResponse({})
                return jsonResponse({ cloudflareAccess: state.methods === 'on' })
            }
            if (path === '/api/auth/cloudflare') {
                // The answer is decided when the request is made; a held
                // request delivers it later.
                const answer = state.access
                if (state.gate) {
                    const gate = state.gate
                    state.gate = null
                    state.held += 1
                    await gate
                }
                if (answer === 'gateway-400') return jsonResponse({ error: 'Bad request' }, 400)
                if (answer === 'denied') return jsonResponse({ error: 'Access denied' }, 403)
                if (answer === 'hub-401') return jsonResponse({ error: 'Invalid Cloudflare Access assertion' }, 401)
                if (answer === 'disabled') return jsonResponse({ error: 'Not Found' }, 404)
                if (answer === 'edge-redirect') {
                    // An Access edge that no longer has a session answers with a
                    // cross-origin redirect, which fetch reports as opaque.
                    const redirect = new Response(null)
                    Object.defineProperty(redirect, 'type', { value: 'opaqueredirect' })
                    return redirect
                }
                return jsonResponse({ token: ACCESS_TOKEN, user: { id: 1, firstName: 'Web User' } })
            }
            if (path === '/api/auth') {
                if (!String(init?.body).includes('accessToken')) {
                    return jsonResponse({ token: TELEGRAM_TOKEN, user: { id: 7, firstName: 'Telegram User' } })
                }
                if (state.tokenRevoked) return jsonResponse({ error: 'Invalid access token' }, 401)
                return jsonResponse({ token: STORED_TOKEN, user: { id: 3, firstName: 'Token User' } })
            }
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
    function open(kind: TabKind): Tab {
        window.history.replaceState(null, '', kind === 'telegram' ? '/?initData=tg-init-data' : '/')
        if (kind === 'token') localStorage.setItem(`hapi_access_token::${HUB}`, 'stored-cli-token')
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
        return tab
    }

    async function boot(kind: TabKind): Promise<Tab> {
        const tab = open(kind)
        await waitFor(() => expect(tab.container.querySelector('[data-testid="shell"]')).not.toBeNull())
        return tab
    }

    async function deliverStorageChange() {
        await act(async () => {
            // A keyless storage event is what every tab sees for any change.
            window.dispatchEvent(new StorageEvent('storage', { key: null, storageArea: localStorage }))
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

    it.each<[string, AccessAnswer]>([
        ['a Hub denial', 'denied'],
        ['an Access edge sign-out redirect', 'edge-redirect'],
        ['a Hub rejection of the assertion', 'hub-401'],
        ['Access being disabled on the Hub', 'disabled'],
    ])('retires a sibling Access tab on %s while a Telegram tab owns the shared marker', async (_label, answer) => {
        const accessA = await boot('access')
        const accessB = await boot('access')
        const telegram = await boot('telegram')
        const telegramMarker = readLastIdentityKey(HUB)
        expect(typeof telegramMarker).toBe('string')
        await deliverStorageChange()
        expect(reloadMocks.reload).not.toHaveBeenCalled()
        audienceMocks.post.mockClear()

        state.access = answer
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

    it.each<[string, AccessAnswer]>([
        ['a Hub denial', 'denied'],
        ['an Access edge sign-out redirect', 'edge-redirect'],
        ['a Hub rejection of the assertion', 'hub-401'],
    ])('retires an open Access tab when a newly opened tab meets %s', async (_label, answer) => {
        const open1 = await boot('access')
        const telegram = await boot('telegram')
        await deliverStorageChange()
        expect(reloadMocks.reload).not.toHaveBeenCalled()

        // The new tab never held a session; its exchange is the first to see
        // that the browser's Access session no longer signs in.
        state.access = answer
        const fresh = open('access')
        await waitFor(() => expect(fresh.container.textContent).toMatch(/Cloudflare Access|Access denied|Auth failed/))
        expect(fresh.container.querySelector('[data-testid="shell"]')).toBeNull()
        await deliverStorageChange()

        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        expect(open1.container.querySelector('[data-testid="shell"]')).toBeNull()
        expect(telegram.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', TELEGRAM_TOKEN)
    })

    it('keeps a re-validated Access tab open after a sibling recorded a rejection that did not hold', async () => {
        const accessA = await boot('access')
        let accessB = await boot('access')

        state.access = 'hub-401'
        state.rejectNextSessions = true
        await act(async () => {
            accessA.container.querySelector<HTMLButtonElement>('button')!.click()
        })
        await waitFor(() => expect(accessA.container.querySelector('[data-testid="shell"]')).toBeNull())
        await deliverStorageChange()
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))

        // The reload asks the hub again; this time the session is accepted.
        state.access = 'ok'
        accessB.unmount()
        accessB = await boot('access')
        await deliverStorageChange()

        expect(reloadMocks.reload).toHaveBeenCalledTimes(1)
        expect(accessB.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', ACCESS_TOKEN)
    })

    it('does not reload a stored-token tab when a Telegram tab signs in beside it', async () => {
        const token = await boot('token')
        const telegram = await boot('telegram')
        await deliverStorageChange()

        expect(reloadMocks.reload).not.toHaveBeenCalled()
        expect(token.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', STORED_TOKEN)
        expect(telegram.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', TELEGRAM_TOKEN)
    })

    it('keeps an open stored-token tab when a new tab\'s unvalidated token is rejected', async () => {
        const telegram = await boot('telegram')
        const open1 = await boot('token')
        // The open token tab owns the shared marker and the push audience.
        const marker = readLastIdentityKey(HUB)
        expect(typeof marker).toBe('string')
        audienceMocks.post.mockClear()

        // A bad link or a mistyped token never held a session; the hub's
        // refusal of it says nothing about the sign-in the other tab holds.
        state.tokenRevoked = true
        const fresh = open('token')
        await waitFor(() => expect(fresh.container.textContent).toMatch(/Invalid access token/))
        await deliverStorageChange()

        expect(reloadMocks.reload).not.toHaveBeenCalled()
        expect(open1.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', STORED_TOKEN)
        expect(telegram.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', TELEGRAM_TOKEN)
        expect(readLastIdentityKey(HUB)).toBe(marker)
        expect(audienceMocks.post.mock.calls.some(([audience]) => audience === null)).toBe(false)
    })

    it('leaves the shared marker and push audience of a sibling account alone when a tab retires without a Hub answer', async () => {
        const accessA = await boot('access')
        await deliverStorageChange()

        // Another tab signed in as a different account now owns the record and the marker.
        writeCredentialIdentity(HUB, 'access', 'other-account')
        writeLastIdentityKey(HUB, 'other-account')
        audienceMocks.post.mockClear()

        state.access = 'gateway-400'
        state.rejectNextSessions = true
        await act(async () => {
            accessA.container.querySelector<HTMLButtonElement>('button')!.click()
        })
        await waitFor(() => expect(accessA.container.querySelector('[data-testid="shell"]')).toBeNull())

        expect(readCredentialIdentity(HUB, 'access')).toBe('other-account')
        expect(readLastIdentityKey(HUB)).toBe('other-account')
        expect(audienceMocks.post.mock.calls.some(([audience]) => audience === null)).toBe(false)
    })

    it('retires a stored-token sibling when a validated stored-token tab is refused by the hub', async () => {
        const tokenA = await boot('token')
        const tokenB = await boot('token')
        const telegram = await boot('telegram')

        state.tokenRevoked = true
        state.rejectNextSessions = true
        await act(async () => {
            tokenA.container.querySelector<HTMLButtonElement>('button')!.click()
        })
        await waitFor(() => expect(tokenA.container.querySelector('[data-testid="shell"]')).toBeNull())
        await deliverStorageChange()

        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        expect(tokenB.container.querySelector('[data-testid="shell"]')).toBeNull()
        expect(telegram.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', TELEGRAM_TOKEN)
    })

    it('does not retire a sibling Access tab when the refusal is a gateway 400 rather than the hub\'s answer', async () => {
        const accessA = await boot('access')
        const accessB = await boot('access')
        await deliverStorageChange()
        const marker = readLastIdentityKey(HUB)
        expect(typeof marker).toBe('string')
        audienceMocks.post.mockClear()

        state.access = 'gateway-400'
        state.rejectNextSessions = true
        await act(async () => {
            accessA.container.querySelector<HTMLButtonElement>('button')!.click()
        })
        await waitFor(() => expect(accessA.container.querySelector('[data-testid="shell"]')).toBeNull())
        await deliverStorageChange()

        expect(reloadMocks.reload).not.toHaveBeenCalled()
        expect(readCredentialIdentity(HUB, 'access')).not.toBeNull()
        expect(accessB.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', ACCESS_TOKEN)
        // Both tabs hold the same account: the tab-local failure leaves the
        // shared marker and the push audience to the healthy tab.
        expect(readLastIdentityKey(HUB)).toBe(marker)
        expect(audienceMocks.post.mock.calls.some(([audience]) => audience === null)).toBe(false)
    })

    it('does not let a validation that began before a sibling\'s refusal record the identity again', async () => {
        const accessA = await boot('access')
        await boot('telegram')
        await deliverStorageChange()

        // A second Access tab starts validating, and its answer is held back.
        let release: () => void = () => {}
        state.gate = new Promise<void>((resolve) => { release = resolve })
        const late = open('access')
        await waitFor(() => expect(state.held).toBe(1))

        // Meanwhile the Hub refuses the Access session in the first tab.
        state.access = 'hub-401'
        state.rejectNextSessions = true
        await act(async () => {
            accessA.container.querySelector<HTMLButtonElement>('button')!.click()
        })
        await waitFor(() => expect(accessA.container.querySelector('[data-testid="shell"]')).toBeNull())
        expect(readCredentialIdentity(HUB, 'access')).toBeNull()

        const markerAfterRefusal = readLastIdentityKey(HUB)
        audienceMocks.post.mockClear()
        await act(async () => { release() })
        // The late tab follows the refusal instead of undoing it.
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        // It never took the marker, posted an audience or showed the account.
        expect(readLastIdentityKey(HUB)).toBe(markerAfterRefusal)
        expect(audienceMocks.post.mock.calls.some(([audience]) => audience !== null)).toBe(false)
        expect(readCredentialIdentity(HUB, 'access')).toBeNull()
        expect(late.container.querySelector('[data-testid="shell"]')).toBeNull()
    })

    it('retires an open Access tab when the hub says Access is off', async () => {
        const accessA = await boot('access')
        await deliverStorageChange()
        const marker = readLastIdentityKey(HUB)
        expect(typeof marker).toBe('string')
        expect(readCredentialIdentity(HUB, 'access')).toEqual(expect.any(String))
        audienceMocks.post.mockClear()
        cacheMocks.clear.mockClear()

        // A new tab learns from the hub that Access is off and offers manual login.
        state.methods = 'off'
        const fresh = open('access')
        await waitFor(() => expect(readCredentialIdentity(HUB, 'access')).toBeNull())
        expect(fresh.container.querySelector('[data-testid="shell"]')).toBeNull()
        // The refused account's marker goes with the refusal, and its cached
        // API answers are dropped.
        expect(readLastIdentityKey(HUB)).toBeNull()
        expect(cacheMocks.clear).toHaveBeenCalled()
        await deliverStorageChange()

        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        expect(accessA.container.querySelector('[data-testid="shell"]')).toBeNull()
        expect(audienceMocks.post.mock.calls.some(([audience]) => audience !== null)).toBe(false)
    })

    it.each(['not-found', 'empty', 'server-error'] as const)(
        'leaves open Access tabs alone when discovery answers %s rather than an explicit disabled capability',
        async (answer) => {
            const accessA = await boot('access')
            await deliverStorageChange()
            const marker = readLastIdentityKey(HUB)
            const record = localStorage.getItem(`hapi:credential-identity:access:${HUB}`)
            expect(record).not.toBeNull()
            audienceMocks.post.mockClear()
            cacheMocks.clear.mockClear()

            state.methods = answer
            const fresh = open('access')
            await waitFor(() => expect(fresh.container.textContent).not.toBe(''))
            await deliverStorageChange()

            expect(localStorage.getItem(`hapi:credential-identity:access:${HUB}`)).toBe(record)
            // A failed discovery is not proof of sign-out, so it also leaves
            // the shared marker and audience to the tab that holds them. A
            // 404 or loose body is a proven credential-less boot, which
            // reconciles as signed out like any other.
            if (answer === 'server-error') {
                expect(readLastIdentityKey(HUB)).toBe(marker)
                expect(audienceMocks.post.mock.calls.some(([audience]) => audience === null)).toBe(false)
                expect(cacheMocks.clear).not.toHaveBeenCalled()
            }
            expect(reloadMocks.reload).not.toHaveBeenCalled()
            expect(accessA.container.querySelector('[data-testid="shell"]')).toHaveAttribute('data-token', ACCESS_TOKEN)
        },
    )

    it('opens an Access notification only in the tab signed in as that account', async () => {
        const handlers = new Set<(event: MessageEvent<unknown>) => void>()
        const originalSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                controller: null,
                ready: new Promise(() => {}),
                register: vi.fn(async () => ({ update: vi.fn(async () => {}), addEventListener: vi.fn(), removeEventListener: vi.fn() })),
                addEventListener: vi.fn((type: string, handler: (event: MessageEvent<unknown>) => void) => {
                    if (type === 'message') handlers.add(handler)
                }),
                removeEventListener: vi.fn((_type: string, handler: (event: MessageEvent<unknown>) => void) => {
                    handlers.delete(handler)
                }),
            },
        })
        try {
            await boot('access')
            await boot('telegram')

            // The worker offers the click to each tab in turn, most recently
            // focused first: here the Telegram tab of another account.
            const click = {
                type: 'HAPI_NOTIFICATION_CLICK',
                url: `${HUB}/sessions/session-1`,
                audience: { ns: 'default', sub: 'alice-sub' },
            }
            const replies = [...handlers].map((handler) => {
                const port = { postMessage: vi.fn() }
                handler({ data: click, ports: [port] } as unknown as MessageEvent<unknown>)
                return port.postMessage.mock.calls[0]?.[0] as { type: string } | undefined
            }).filter((reply) => reply !== undefined)

            expect(replies.map((reply) => reply.type)).toEqual([
                'HAPI_NOTIFICATION_CLICK_HANDLED',
                'HAPI_NOTIFICATION_CLICK_DECLINED',
            ])
            expect(routerMocks.push).toHaveBeenCalledTimes(1)
            expect(routerMocks.push).toHaveBeenCalledWith('/sessions/session-1')
        } finally {
            cleanup()
            if (originalSw) Object.defineProperty(navigator, 'serviceWorker', originalSw)
            else Reflect.deleteProperty(navigator, 'serviceWorker')
        }
    })
})
