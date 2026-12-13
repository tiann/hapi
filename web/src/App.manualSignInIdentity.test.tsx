// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { getAskUserQuestionDraft, saveAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { queryClient } from '@/lib/query-client'

vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: vi.fn() }
})

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { token } = useAppContext()
        return (
            <div data-testid="shell" data-token={token}>
                <div data-testid="boot-draft">{getAskUserQuestionDraft('shared:tool-1')?.fallbackText ?? 'none'}</div>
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
vi.mock('@/components/LoginPrompt', () => ({
    LoginPrompt: (props: { onLogin?: (token: string) => void }) => (
        <button type="button" onClick={() => props.onLogin?.('manual-cli-token')}>Manual Sign In</button>
    )
}))

import { App } from './App'

function fakeJwt(uid: string): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid, ns: 'default', authMethod: 'accessToken',
        exp: Math.floor(Date.now() / 1000) + 3600
    })}.signature`
}

const MANUAL_TOKEN = fakeJwt('1')

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function stubFetch() {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
        const path = new URL(String(input), window.location.href).pathname
        if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: false })
        if (path === '/api/auth') return jsonResponse({ token: MANUAL_TOKEN, user: { id: 1, firstName: 'Manual User' } })
        if (path === '/api/sessions') return jsonResponse({ sessions: [] })
        if (path === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
        return jsonResponse({ error: 'Not Found' }, 404)
    }))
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

describe('App — manual sign-in after signed-out boot', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        queryClient.clear()
        window.history.replaceState(null, '', '/')
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('records the validated identity so same-account reload keeps drafts', async () => {
        stubFetch()
        renderApp()

        await waitFor(() => expect(screen.getByRole('button', { name: 'Manual Sign In' })).toBeInTheDocument())
        await act(async () => { screen.getByRole('button', { name: 'Manual Sign In' }).click() })
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', MANUAL_TOKEN))

        saveAskUserQuestionDraft('shared:tool-1', {
            step: 1,
            selectedByQuestion: [[0]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'manual draft',
        })

        cleanup()
        renderApp()
        await waitFor(() => expect(screen.getByTestId('shell')).toHaveAttribute('data-token', MANUAL_TOKEN))

        expect(screen.getByTestId('boot-draft')).toHaveTextContent('manual draft')
        expect(getAskUserQuestionDraft('shared:tool-1')?.fallbackText).toBe('manual draft')
    })
})
