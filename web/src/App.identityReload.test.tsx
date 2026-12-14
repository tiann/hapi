// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { getAskUserQuestionDraft, saveAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { queryClient } from '@/lib/query-client'
import { credentialIdentityStorageKey, readCredentialIdentity, readLastIdentityKey, readLastIdentityRevision, writeCredentialIdentity, writeLastIdentityKey } from '@/lib/identity-switch'

const reloadMocks = vi.hoisted(() => ({ reload: vi.fn(), lastApi: null as ReturnType<typeof useAppContext>['api'] | null }))

vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: reloadMocks.reload }
})

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { api, token } = useAppContext()
        reloadMocks.lastApi = api
        return (
            <div data-testid="shell" data-token={token}>
                <div data-testid="boot-draft">{getAskUserQuestionDraft('shared:tool-1')?.fallbackText ?? 'none'}</div>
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

function fakeJwt(sub: string, expOffsetSeconds = 3600): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid: 1, ns: sub === 'alice' ? 'default' : 'work', authMethod: 'cloudflareAccess',
        cfAccessSub: sub, cfAccessEmail: `${sub}@example.com`,
        exp: Math.floor(Date.now() / 1000) + expOffsetSeconds
    })}.signature`
}

const ACCESS_RECORD_KEY = credentialIdentityStorageKey(HUB, 'access')
const ALICE_KEY = JSON.stringify(['cloudflareAccess', 'default', 'alice-sub', 'alice@example.com', '1'])

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function renderApp() {
    return render(
        <I18nProvider>
            <QueryClientProvider client={queryClient}>
                <App />
            </QueryClientProvider>
        </I18nProvider>,
    )
}

function stubFetch(activeJwt: { current: string }, state: { rejectNextSessions: boolean }) {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
        const path = new URL(String(input), window.location.href).pathname
        if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
        if (path === '/api/auth/cloudflare' || path === '/api/auth') return jsonResponse({ token: activeJwt.current, user: { id: 1, firstName: 'Web User' } })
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
}

describe('App — identity change reloads instead of rewriting outgoing state', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        queryClient.clear()
        reloadMocks.reload.mockReset()
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('reloads exactly once, keeps the outgoing subtree, and clears late writes on the next boot', async () => {
        writeLastIdentityKey(HUB, ALICE_KEY)
        const aliceToken = fakeJwt('alice')
        const bobToken = fakeJwt('bob')
        const activeJwt = { current: aliceToken }
        const state = { rejectNextSessions: false }
        stubFetch(activeJwt, state)

        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', aliceToken))

        queryClient.setQueryData(['alice-only'], { owner: 'alice' })
        saveAskUserQuestionDraft('shared:tool-1', {
            step: 1,
            selectedByQuestion: [[0]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'alice answer',
        })

        activeJwt.current = bobToken
        state.rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))

        // The detected switch must not clear the outgoing tree itself: with the
        // reload navigation mocked out, the old document keeps its state.
        expect(queryClient.getQueryData(['alice-only'])).toEqual({ owner: 'alice' })
        expect(getAskUserQuestionDraft('shared:tool-1')?.fallbackText).toBe('alice answer')

        // A late producer from the outgoing identity writes one more answer.
        saveAskUserQuestionDraft('shared:tool-1', {
            step: 1,
            selectedByQuestion: [[0]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'alice late answer',
        })

        // Simulate the reload: a fresh document boots as Bob with Alice's marker.
        cleanup()
        localStorage.setItem(`hapi_access_token::${HUB}`, activeJwt.current)
        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', bobToken))

        expect(screen.getByTestId('boot-draft')).toHaveTextContent('none')
        expect(getAskUserQuestionDraft('shared:tool-1')).toBeNull()
    })

    it('does not reload for a same-identity refresh', async () => {
        const aliceToken = fakeJwt('alice')
        const activeJwt = { current: aliceToken }
        const state = { rejectNextSessions: false }
        stubFetch(activeJwt, state)

        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', aliceToken))

        state.rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        await act(async () => { await Promise.resolve() })

        expect(reloadMocks.reload).not.toHaveBeenCalled()
    })

    it('retires the outgoing authenticated tree and prevents replacement JWT use when reload is suppressed', async () => {
        const swPostMessage = vi.fn()
        const originalSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                controller: { postMessage: swPostMessage },
                register: vi.fn(async () => ({
                    update: vi.fn(async () => {}),
                    addEventListener: vi.fn(),
                    removeEventListener: vi.fn(),
                })),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            },
        })
        const aliceToken = fakeJwt('alice')
        const encode = (value: unknown) => btoa(JSON.stringify(value))
            .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const bobSameNsToken = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
            uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
            cfAccessSub: 'bob', cfAccessEmail: 'bob@example.com',
            exp: Math.floor(Date.now() / 1000) + 3600
        })}.signature`
        const activeJwt = { current: aliceToken }
        let rejectNextSessions = false
        const authHeadersSeen: Array<string | null> = []
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ token: activeJwt.current, user: { id: 1, firstName: 'Web User' } })
            if (path === '/api/sessions') {
                authHeadersSeen.push(new Headers(init?.headers).get('authorization'))
                if (rejectNextSessions) {
                    rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            if (path === '/api/sessions/shared/messages') {
                authHeadersSeen.push(new Headers(init?.headers).get('authorization'))
                return jsonResponse({ ok: true })
            }
            if (path === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        try {
            // Two open tabs signed in as Alice (ordinary two-tab session).
            renderApp()
            renderApp()
            await waitFor(() => expect(screen.getAllByTestId('shell')).toHaveLength(2))
            for (const shell of screen.getAllByTestId('shell')) {
                expect(shell).toHaveAttribute('data-token', aliceToken)
            }
            await waitFor(() => expect(swPostMessage).toHaveBeenCalledWith(expect.objectContaining({
                type: 'push-audience',
                audience: { ns: 'default', sub: 'alice' },
            })))
            const aliceRevision = readLastIdentityRevision(HUB)
            expect(aliceRevision).toBeTypeOf('number')
            swPostMessage.mockClear()
            const outgoingApi = reloadMocks.lastApi!

            activeJwt.current = bobSameNsToken
            rejectNextSessions = true
            await act(async () => { screen.getAllByRole('button', { name: 'Fetch Sessions' })[0].click() })
            await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))

            // Tab 1 retires its authenticated tree, invalidates the shared
            // marker/revision, and clears the worker's audience with a newer revision.
            expect(screen.getAllByTestId('shell')).toHaveLength(1)
            expect(readLastIdentityKey(HUB)).toBeNull()
            const clearedRevision = readLastIdentityRevision(HUB)
            expect(clearedRevision).toBeGreaterThan(aliceRevision!)
            expect(swPostMessage).toHaveBeenCalledWith({
                type: 'push-audience',
                audience: null,
                revision: clearedRevision,
            })

            // Focusing the sibling Alice tab must not repost Alice's stale audience.
            swPostMessage.mockClear()
            await act(async () => { window.dispatchEvent(new Event('focus')) })
            expect(swPostMessage).not.toHaveBeenCalledWith(expect.objectContaining({
                type: 'push-audience',
                audience: { ns: 'default', sub: 'alice' },
            }))

            authHeadersSeen.length = 0
            await outgoingApi.sendMessage('shared', 'alice draft').catch(() => {})
            expect(authHeadersSeen).not.toContain(`Bearer ${bobSameNsToken}`)
        } finally {
            cleanup()
            if (originalSw) {
                Object.defineProperty(navigator, 'serviceWorker', originalSw)
            } else {
                Reflect.deleteProperty(navigator, 'serviceWorker')
            }
        }
    })

    it('hides the outgoing account view and reloads when a sibling window validates a different account', async () => {
        const aliceToken = fakeJwt('alice')
        const bobToken = fakeJwt('bob')
        const activeJwt = { current: aliceToken }
        const state = { rejectNextSessions: false }
        stubFetch(activeJwt, state)

        const renderTab = () => render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient()}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )

        // Tab A boots as Alice.
        renderTab()
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', aliceToken))
        const aliceMarker = readLastIdentityKey(HUB)
        expect(typeof aliceMarker).toBe('string')

        // Same-identity sibling and null marker (sign-out) must not trigger a reload.
        const tabSame = renderTab()
        await waitFor(() => expect(screen.getAllByTestId('shell')).toHaveLength(2))
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: ACCESS_RECORD_KEY,
                newValue: localStorage.getItem(ACCESS_RECORD_KEY),
                storageArea: localStorage,
            }))
            window.dispatchEvent(new Event('focus'))
        })
        expect(reloadMocks.reload).not.toHaveBeenCalled()
        tabSame.unmount()

        writeLastIdentityKey(HUB, null)
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: `hapi:last-identity:${HUB}`,
                newValue: JSON.stringify(null),
                storageArea: localStorage,
            }))
            window.dispatchEvent(new Event('focus'))
        })
        expect(reloadMocks.reload).not.toHaveBeenCalled()
        expect(screen.getByTestId('shell')).toHaveAttribute('data-token', aliceToken)
        writeLastIdentityKey(HUB, aliceMarker!)

        // Tab B boots as Bob and updates the shared localStorage marker.
        activeJwt.current = bobToken
        renderTab()
        await waitFor(() => {
            const shells = screen.getAllByTestId('shell')
            expect(shells.some((el) => el.getAttribute('data-token') === bobToken)).toBe(true)
        })
        const bobMarker = readLastIdentityKey(HUB)
        expect(bobMarker).not.toBe(aliceMarker)

        // Deliver the cross-tab storage notification to the open tabs.
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: ACCESS_RECORD_KEY,
                newValue: localStorage.getItem(ACCESS_RECORD_KEY),
                storageArea: localStorage,
            }))
        })

        // Tab A hides Alice's view and reloads once; Tab B keeps showing Bob with no loop.
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        const remainingShells = screen.getAllByTestId('shell')
        expect(remainingShells).toHaveLength(1)
        expect(remainingShells[0]).toHaveAttribute('data-token', bobToken)
        expect(readLastIdentityKey(HUB)).toBe(bobMarker)

        // Further storage/focus events must not loop or reload Tab B.
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: ACCESS_RECORD_KEY,
                newValue: localStorage.getItem(ACCESS_RECORD_KEY),
                storageArea: localStorage,
            }))
            window.dispatchEvent(new Event('focus'))
        })
        expect(reloadMocks.reload).toHaveBeenCalledTimes(1)
        expect(screen.getAllByTestId('shell')).toHaveLength(1)
        expect(screen.getByTestId('shell')).toHaveAttribute('data-token', bobToken)
    })

    it('falls back to focus check to hide the outgoing account view when a storage event was missed', async () => {
        const aliceToken = fakeJwt('alice')
        const bobToken = fakeJwt('bob')
        const activeJwt = { current: aliceToken }
        const state = { rejectNextSessions: false }
        stubFetch(activeJwt, state)

        const renderTab = () => render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient()}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )

        renderTab()
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', aliceToken))

        activeJwt.current = bobToken
        renderTab()
        await waitFor(() => {
            const shells = screen.getAllByTestId('shell')
            expect(shells.some((el) => el.getAttribute('data-token') === bobToken)).toBe(true)
        })
        const bobMarker = readLastIdentityKey(HUB)

        // No StorageEvent dispatched: focusing the window still detects the switch.
        await act(async () => {
            window.dispatchEvent(new Event('focus'))
        })

        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        const remainingShells = screen.getAllByTestId('shell')
        expect(remainingShells).toHaveLength(1)
        expect(remainingShells[0]).toHaveAttribute('data-token', bobToken)
        expect(readLastIdentityKey(HUB)).toBe(bobMarker)
    })

    it('hides a sibling Alice view as soon as another tab verifies a switch to Bob even when reload is canceled', async () => {
        const aliceToken = fakeJwt('alice')
        const bobToken = fakeJwt('bob')
        const activeJwt = { current: aliceToken }
        const state = { rejectNextSessions: false }
        stubFetch(activeJwt, state)

        const renderTab = () => render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient()}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )

        // Two open tabs both signed in as Alice.
        renderTab()
        renderTab()
        await waitFor(() => expect(screen.getAllByTestId('shell')).toHaveLength(2))
        // Ensure passive sibling-switch effects on both tabs have attached.
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

        // Tab 1 verifies a switch to Bob while reload is canceled (marker is null).
        activeJwt.current = bobToken
        state.rejectNextSessions = true
        await act(async () => { screen.getAllByRole('button', { name: 'Fetch Sessions' })[0].click() })
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        expect(readLastIdentityKey(HUB)).toBeNull()

        // Deliver the cross-tab storage event for the verified switch signal.
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: ACCESS_RECORD_KEY,
                newValue: localStorage.getItem(ACCESS_RECORD_KEY),
                storageArea: localStorage,
            }))
        })

        // Tab 2 must immediately hide Alice's view and request its own reload
        // even though Tab 1's reload was canceled and never wrote Bob's marker.
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(2))
        expect(screen.queryAllByTestId('shell')).toHaveLength(0)
        expect(readLastIdentityKey(HUB)).toBeNull()

        // Subsequent storage/focus events must not loop.
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: ACCESS_RECORD_KEY,
                newValue: localStorage.getItem(ACCESS_RECORD_KEY),
                storageArea: localStorage,
            }))
            window.dispatchEvent(new Event('focus'))
        })
        expect(reloadMocks.reload).toHaveBeenCalledTimes(2)
    })

    it.each([
        [403, 'Access denied', true],
        [403, 'Access denied', false],
        [401, 'Invalid Cloudflare Access assertion', true],
        [401, 'Invalid Cloudflare Access assertion', false],
        [404, 'Cloudflare Access disabled', true],
        [404, 'Cloudflare Access disabled', false],
    ] as const)('retires sibling views on %i %s (fresh tab %s)', async (status, error, fresh) => {
        let rejected = false
        let exchanges = 0
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), HUB).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                exchanges++
                return rejected
                    ? jsonResponse({ error }, status)
                    : jsonResponse({ token: fakeJwt('alice'), user: { id: 1, firstName: 'Alice' } })
            }
            if (path === '/api/sessions' && rejected) return jsonResponse({ error: 'Invalid token' }, 401)
            return jsonResponse({ sessions: [] })
        }))

        renderApp()
        await screen.findByTestId('shell')
        expect(readCredentialIdentity(HUB, 'access')).toBe(readLastIdentityKey(HUB))
        const revision = readLastIdentityRevision(HUB)
        const siblingApi = reloadMocks.lastApi!
        rejected = fresh
        renderApp()
        if (!fresh) {
            await waitFor(() => expect(screen.getAllByTestId('shell')).toHaveLength(2))
            rejected = true
            await act(async () => { screen.getAllByRole('button', { name: 'Fetch Sessions' })[1].click() })
        }
        await screen.findByRole('button', { name: 'Retry' })
        expect(readLastIdentityKey(HUB)).toBeNull()
        const cleared = readLastIdentityRevision(HUB)
        expect(cleared).toBeGreaterThan(revision!)
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', { key: ACCESS_RECORD_KEY }))
        })
        expect(screen.queryByTestId('shell')).not.toBeInTheDocument()
        expect(reloadMocks.reload).toHaveBeenCalledTimes(1)
        expect(readLastIdentityRevision(HUB)).toBe(cleared)
        expect(readCredentialIdentity(HUB, 'access')).toBeNull()
        const before = exchanges
        await act(async () => {
            window.dispatchEvent(new Event('focus'))
            window.dispatchEvent(new Event('online'))
            await siblingApi.getSessions().catch(() => {})
        })
        expect(exchanges).toBe(before)
        expect(screen.queryByTestId('shell')).not.toBeInTheDocument()
    })

    it('keeps the rejection recorded when a second denial arrives before the sibling wakes', async () => {
        const activeJwt = { current: fakeJwt('alice') }
        stubFetch(activeJwt, { rejectNextSessions: false })
        renderApp()
        await screen.findByTestId('shell')
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), HUB).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            return jsonResponse({ error: 'Access denied' }, 403)
        }))
        const second = renderApp()
        await screen.findByRole('button', { name: 'Retry' })
        const revision = readLastIdentityRevision(HUB)
        second.unmount()
        renderApp()
        await screen.findByRole('button', { name: 'Retry' })
        await act(async () => { window.dispatchEvent(new Event('focus')) })
        expect(screen.queryByTestId('shell')).not.toBeInTheDocument()
        expect(readLastIdentityRevision(HUB)).toBe(revision)
    })

    it('keeps a newer revision of the same account when a delayed denial arrives', async () => {
        let finish!: (response: Response) => void
        let refresh = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), HUB).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                if (refresh) return new Promise<Response>((resolve) => { finish = resolve })
                return jsonResponse({ token: fakeJwt('alice'), user: { id: 1, firstName: 'Alice' } })
            }
            return refresh ? jsonResponse({ error: 'Invalid token' }, 401) : jsonResponse({ sessions: [] })
        }))
        renderApp()
        await screen.findByTestId('shell')
        const alice = readLastIdentityKey(HUB)!
        refresh = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        // Another tab validates the same account again before the denial lands.
        writeLastIdentityKey(HUB, alice)
        writeCredentialIdentity(HUB, 'access', alice)
        const revision = readLastIdentityRevision(HUB)
        await act(async () => { finish(jsonResponse({ error: 'Access denied' }, 403)) })
        await screen.findByRole('button', { name: 'Retry' })
        expect(readLastIdentityKey(HUB)).toBe(alice)
        expect(readLastIdentityRevision(HUB)).toBe(revision)
        expect(readCredentialIdentity(HUB, 'access')).toBe(alice)
    })

    it('publishes an explicit logout for the account that was recovering without retiring it on the network error', async () => {
        localStorage.setItem(`hapi_access_token::${HUB}`, 'fixture')
        const token = `header.${btoa(JSON.stringify({ uid: 1, ns: 'default' }))}.signature`
        let offline = false
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), HUB).pathname
            if (path === '/api/auth') {
                if (offline) throw new TypeError('Offline')
                return jsonResponse({ token, user: { id: 1, firstName: 'Alice' } })
            }
            return jsonResponse({ sessions: [] })
        }))
        renderApp()
        await screen.findByTestId('shell')
        const revision = readLastIdentityRevision(HUB)
        offline = true
        renderApp()
        const logout = await screen.findByRole('button', { name: 'Sign out and choose hub' })
        expect(readLastIdentityRevision(HUB)).toBe(revision)
        expect(screen.getByTestId('shell')).toBeInTheDocument()
        await act(async () => { logout.click() })
        await act(async () => { window.dispatchEvent(new Event('focus')) })
        expect(screen.queryByTestId('shell')).not.toBeInTheDocument()
        expect(readLastIdentityKey(HUB)).toBeNull()
        expect(readLastIdentityRevision(HUB)).toBeGreaterThan(revision!)
    })

    it('keeps a retired tab from re-authenticating on online or focus events after a canceled reload', async () => {
        const aliceToken = fakeJwt('alice')
        const bobToken = fakeJwt('bob')
        const bobMarker = JSON.stringify(['cloudflareAccess', 'work', 'bob', 'bob@example.com', '1'])
        const activeJwt = { current: aliceToken }
        const state = { rejectNextSessions: false }
        let cfAuthCalls = 0
        vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
            const path = new URL(String(input), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') {
                cfAuthCalls += 1
                return jsonResponse({ token: activeJwt.current, user: { id: 1, firstName: 'Web User' } })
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

        // 1. Sibling switch with canceled reload followed by online/focus events.
        const tabA = render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient()}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', aliceToken))
        expect(cfAuthCalls).toBe(1)

        activeJwt.current = bobToken
        writeLastIdentityKey(HUB, bobMarker)
        writeCredentialIdentity(HUB, 'access', bobMarker)
        await act(async () => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: ACCESS_RECORD_KEY,
                newValue: localStorage.getItem(ACCESS_RECORD_KEY),
                storageArea: localStorage,
            }))
        })
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(1))
        expect(screen.queryByTestId('shell')).not.toBeInTheDocument()

        await act(async () => {
            window.dispatchEvent(new Event('online'))
            window.dispatchEvent(new Event('focus'))
            document.dispatchEvent(new Event('visibilitychange'))
            await new Promise((resolve) => setTimeout(resolve, 25))
        })
        expect(cfAuthCalls).toBe(1)
        tabA.unmount()

        // 2. In-tab switch with canceled reload followed by online/focus events.
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        activeJwt.current = aliceToken
        render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient()}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', aliceToken))
        expect(cfAuthCalls).toBe(2)

        activeJwt.current = bobToken
        state.rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        await waitFor(() => expect(reloadMocks.reload).toHaveBeenCalledTimes(2))
        expect(cfAuthCalls).toBe(3)

        await act(async () => {
            window.dispatchEvent(new Event('online'))
            window.dispatchEvent(new Event('focus'))
            document.dispatchEvent(new Event('visibilitychange'))
            await new Promise((resolve) => setTimeout(resolve, 25))
        })
        expect(cfAuthCalls).toBe(3)
    })
})
