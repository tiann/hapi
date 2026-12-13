// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLayoutEffect } from 'react'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import type { ChatToolCall } from '@/chat/types'
import { AskUserQuestionFooter } from '@/components/ToolCard/AskUserQuestionFooter'
import { askUserQuestionDraftKey, getAskUserQuestionDraft, saveAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { writeLastIdentityKey, writeTabIdentityKey } from '@/lib/identity-switch'

vi.mock('@/components/MarkdownRenderer', () => ({
    MarkdownRenderer: ({ content }: { content: string }) => <span>{content}</span>
}))

const identitySwitchMocks = vi.hoisted(() => ({ reload: vi.fn() }))
vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: identitySwitchMocks.reload }
})

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { api } = useAppContext()
        return (
            <div data-testid="shell">
                <AskUserQuestionFooter
                    api={api}
                    sessionId="session-1"
                    tool={pendingQuestionTool()}
                    disabled={false}
                    onDone={() => {}}
                />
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
const DRAFT_KEY = askUserQuestionDraftKey('session-1', 'tool-1')
const ALICE_KEY = JSON.stringify(['cloudflareAccess', 'default', 'alice-sub', 'alice@example.com', '1'])

function pendingQuestionTool(): ChatToolCall {
    return {
        id: 'tool-1',
        name: 'AskUserQuestion',
        state: 'running',
        input: {
            questions: [{
                header: 'Deploy',
                question: 'Deploy to staging?',
                options: [
                    { label: 'Yes', description: null },
                    { label: 'No', description: null },
                ],
                multiSelect: false,
                allowFreeText: false,
            }],
        },
        createdAt: 1,
        startedAt: 1,
        completedAt: null,
        execStartedAt: null,
        execCompletedAt: null,
        description: null,
        permission: { id: 'perm-1', status: 'pending' },
    }
}

function fakeJwt(sub: string, ns = sub === 'alice' ? 'default' : 'work'): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid: 1, ns, authMethod: 'cloudflareAccess',
        cfAccessSub: `${sub}-sub`, cfAccessEmail: `${sub}@example.com`,
        exp: Math.floor(Date.now() / 1000) + 3600
    })}.signature`
}

/**
 * The token a raw CLI access token actually looks like: no identity claims
 * the web app can decode, so it must never name a boot identity.
 */
const RAW_CLI_TOKEN = 'ordinary-cli-access-token'

/**
 * The session a real passkey sign-in stores: the hub signs `typ`, `cid`,
 * `ns` (see hub signPasskeySession) — no `uid`, so decoding it names at most
 * a partial identity.
 */
function fakePasskeySession(): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        typ: 'passkey_session', cid: 'credential-1', ns: 'default',
        iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 30 * 24 * 3600
    })}.signature`
}

const ALICE_JWT = fakeJwt('alice')
const BOB_JWT = fakeJwt('bob')

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function aliceDraft() {
    return {
        step: 1,
        selectedByQuestion: [[0]],
        otherSelectedByQuestion: [false],
        otherTextByQuestion: [''],
        fallbackText: 'alice answer',
    }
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

interface AuthRequestBody {
    initData?: string
    accessToken?: string
    passkeySession?: string
}

/**
 * Records the body of each /api/auth request so a test can name the credential
 * the boot actually exchanged.
 */
function stubHubFetch(
    activeJwt: { current: string },
    state: { rejectNextSessions: boolean },
    options: { authResponse?: Response; authBodies?: AuthRequestBody[] } = {},
) {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
        const path = new URL(String(input), window.location.href).pathname
        if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
        if (path === '/api/auth/cloudflare') {
            return options.authResponse ?? jsonResponse({ token: activeJwt.current, user: { id: 1, firstName: 'Web User' } })
        }
        if (path === '/api/auth') {
            options.authBodies?.push(JSON.parse(String(init?.body ?? '{}')) as AuthRequestBody)
            return options.authResponse ?? jsonResponse({ token: activeJwt.current, user: { id: 1, firstName: 'Web User' } })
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
}

describe('App — identity consumers wait for boot reconciliation', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        identitySwitchMocks.reload.mockReset()
        window.history.replaceState(null, '', '/')
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('does not restore the outgoing identity answer into a credential-less Cloudflare reboot', async () => {
        const activeJwt = { current: ALICE_JWT }
        const state = { rejectNextSessions: false }
        stubHubFetch(activeJwt, state)

        renderApp()
        const yes = await screen.findByRole('radio', { name: 'Yes' })
        await act(async () => { yes.click() })
        expect(screen.getByRole('radio', { name: 'Yes' })).toHaveAttribute('aria-checked', 'true')

        // Alice -> Bob is detected and a reload is requested; the outgoing
        // document keeps rendering until the navigation replaces it.
        activeJwt.current = BOB_JWT
        state.rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        await waitFor(() => expect(identitySwitchMocks.reload).toHaveBeenCalledTimes(1))

        // The outgoing footer's cleanup writes Alice's late draft.
        cleanup()
        expect(getAskUserQuestionDraft(DRAFT_KEY)?.selectedByQuestion).toEqual([[0]])

        // Credential-less reboot as Bob: no stored credential names the boot
        // identity, so the footer must not mount before the boot that proves
        // Bob has cleared Alice's transient stores.
        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())
        // Let the mounted footer's restore effect land before judging what the
        // boot left in the store.
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })
        expect(screen.getByRole('radio', { name: 'Yes' })).toHaveAttribute('aria-checked', 'false')
        expect(getAskUserQuestionDraft(DRAFT_KEY)).toBeNull()
    })

    it('reconciles the Telegram identity rather than a stored token that Telegram preempts', async () => {
        writeLastIdentityKey(HUB, ALICE_KEY)
        writeTabIdentityKey(HUB, ALICE_KEY)
        saveAskUserQuestionDraft(DRAFT_KEY, aliceDraft())
        localStorage.setItem(`hapi_access_token::${HUB}`, ALICE_JWT)
        window.history.replaceState(null, '', '/?initData=tg-init-data')

        const activeJwt = { current: BOB_JWT }
        const state = { rejectNextSessions: false }
        stubHubFetch(activeJwt, state)

        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())

        // Let the mounted footer's restore effect land before judging what the
        // boot left in the store.
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        // The hub proves Bob for the Telegram identity, so Alice's answer must
        // be gone before the footer mounts.
        expect(screen.getByRole('radio', { name: 'Yes' })).toHaveAttribute('aria-checked', 'false')
        expect(getAskUserQuestionDraft(DRAFT_KEY)).toBeNull()
    })

    it('clears the outgoing identity stores when a stored token is preempted into the Telegram binding screen', async () => {
        writeLastIdentityKey(HUB, ALICE_KEY)
        writeTabIdentityKey(HUB, ALICE_KEY)
        saveAskUserQuestionDraft(DRAFT_KEY, aliceDraft())
        localStorage.setItem(`hapi_access_token::${HUB}`, ALICE_JWT)
        window.history.replaceState(null, '', '/?initData=tg-init-data')

        stubHubFetch({ current: BOB_JWT }, { rejectNextSessions: false }, { authResponse: jsonResponse({ error: 'not_bound' }, 401) })

        renderApp()
        await waitFor(() => expect(screen.getByText('Bind Telegram')).toBeInTheDocument())
        await act(async () => { await Promise.resolve() })

        // The binding screen proves the boot holds no identity, so the stored
        // identity's transient stores must not survive into it.
        expect(getAskUserQuestionDraft(DRAFT_KEY)).toBeNull()
    })

    it('reconciles the Telegram identity when initData first appears after render', async () => {
        writeLastIdentityKey(HUB, ALICE_KEY)
        writeTabIdentityKey(HUB, ALICE_KEY)
        saveAskUserQuestionDraft(DRAFT_KEY, aliceDraft())
        localStorage.setItem(`hapi_access_token::${HUB}`, ALICE_JWT)

        const activeJwt = { current: BOB_JWT }
        const state = { rejectNextSessions: false }
        stubHubFetch(activeJwt, state)

        // A launch where Telegram injects its credentials only after the app
        // has rendered: no Telegram marker exists while the boot starts.
        function InjectLateTelegram() {
            useLayoutEffect(() => {
                vi.stubGlobal('Telegram', {
                    WebApp: {
                        initData: 'late-telegram-init-data',
                        themeParams: {},
                        ready: () => {},
                        expand: () => {},
                    },
                })
            }, [])
            return null
        }
        render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                    <InjectLateTelegram />
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )
        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())

        // Let the mounted footer's restore effect land before judging what the
        // boot left in the store.
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        // The hub proves Bob for the late Telegram identity, so Alice's answer
        // must be gone before the footer mounts.
        expect(screen.getByRole('radio', { name: 'Yes' })).toHaveAttribute('aria-checked', 'false')
        expect(getAskUserQuestionDraft(DRAFT_KEY)).toBeNull()
    })

    it('keeps a same-identity boot when the stored credential is a raw CLI access token', async () => {
        // Markers name Bob from a previous boot; the stored credential is the
        // original LoginPrompt token, which names no decodable identity.
        const BOB_KEY = JSON.stringify(['cloudflareAccess', 'work', 'bob-sub', 'bob@example.com', '1'])
        writeLastIdentityKey(HUB, BOB_KEY)
        writeTabIdentityKey(HUB, BOB_KEY)
        saveAskUserQuestionDraft(DRAFT_KEY, {
            step: 1,
            selectedByQuestion: [[1]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'bob answer',
        })
        localStorage.setItem(`hapi_access_token::${HUB}`, RAW_CLI_TOKEN)

        const authBodies: AuthRequestBody[] = []
        stubHubFetch({ current: BOB_JWT }, { rejectNextSessions: false }, { authBodies })

        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        expect(authBodies).toEqual([{ accessToken: RAW_CLI_TOKEN }])
        // The hub proves the same Bob identity: Bob's own draft must survive.
        expect(screen.getByRole('radio', { name: 'No' })).toHaveAttribute('aria-checked', 'true')
        expect(getAskUserQuestionDraft(DRAFT_KEY)?.fallbackText).toBe('bob answer')
    })

    it('restores no outgoing identity when a raw stored CLI token proves a different identity', async () => {
        // The previous boot proved a signed-out state (its markers are null)
        // but its draft writes outlived it. The raw CLI token names no
        // decodable identity, so only the hub can prove Bob and clear Alice.
        writeLastIdentityKey(HUB, null)
        writeTabIdentityKey(HUB, null)
        saveAskUserQuestionDraft(DRAFT_KEY, aliceDraft())
        localStorage.setItem(`hapi_access_token::${HUB}`, RAW_CLI_TOKEN)

        const authBodies: AuthRequestBody[] = []
        stubHubFetch({ current: BOB_JWT }, { rejectNextSessions: false }, { authBodies })

        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        expect(authBodies).toEqual([{ accessToken: RAW_CLI_TOKEN }])
        // The hub proves Bob, so Alice's answer must be gone before the footer
        // mounts.
        expect(screen.getByRole('radio', { name: 'Yes' })).toHaveAttribute('aria-checked', 'false')
        expect(getAskUserQuestionDraft(DRAFT_KEY)).toBeNull()
    })

    it('keeps a same-identity boot when the stored credential is a passkey session', async () => {
        const BOB_KEY = JSON.stringify(['cloudflareAccess', 'work', 'bob-sub', 'bob@example.com', '1'])
        writeLastIdentityKey(HUB, BOB_KEY)
        writeTabIdentityKey(HUB, BOB_KEY)
        saveAskUserQuestionDraft(DRAFT_KEY, {
            step: 1,
            selectedByQuestion: [[1]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'bob answer',
        })
        const passkeySession = fakePasskeySession()
        localStorage.setItem(`hapi_passkey_session::${HUB}`, passkeySession)

        const authBodies: AuthRequestBody[] = []
        stubHubFetch({ current: BOB_JWT }, { rejectNextSessions: false }, { authBodies })

        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())
        await act(async () => { await Promise.resolve() })
        await act(async () => { await Promise.resolve() })

        expect(authBodies).toEqual([{ passkeySession }])
        // The hub proves the same Bob identity: Bob's own draft must survive.
        expect(screen.getByRole('radio', { name: 'No' })).toHaveAttribute('aria-checked', 'true')
        expect(getAskUserQuestionDraft(DRAFT_KEY)?.fallbackText).toBe('bob answer')
    })
})
