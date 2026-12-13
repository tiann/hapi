// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'

vi.mock('@/hooks/useAuth', () => ({
    useAuth: () => ({
        api: new Proxy({ getSessions: vi.fn(), getHealth: vi.fn(async () => ({ status: 'ok' })) }, {
            get(target, prop) {
                if (prop in target) return (target as any)[prop]
                return vi.fn(async () => ({}))
            }
        }),
        token: 'test-token',
        isLoading: false,
        error: null,
        errorStatus: null,
        needsBinding: false,
        connectionError: null,
        retry: vi.fn(),
        retryConnection: vi.fn(),
        cancelRecovery: vi.fn(),
        bind: vi.fn(),
        handleSseClosed: vi.fn(),
    })
}))

vi.mock('@/hooks/useAuthSource', () => ({
    useAuthSource: () => ({
        authSource: { type: 'accessToken' },
        isLoading: false,
        signedOut: false,
        discoveryFailed: false,
        setAccessToken: vi.fn(),
        setPasskeySession: vi.fn(),
        clearAuth: vi.fn(),
    })
}))

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => <div data-testid="shell" />,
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

import { clearAllAskUserQuestionDrafts, getAskUserQuestionDraft, saveAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { App } from './App'

describe('App — undecodable token boot gate', () => {
    afterEach(() => {
        cleanup()
        clearAllAskUserQuestionDrafts()
        vi.unstubAllGlobals()
    })

    it('mounts the account-scoped view when a token is present but its identity cannot be decoded', async () => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))

        render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )

        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())
    })

    it('keeps seeded transient state and writes no identity marker for an undecodable token', async () => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))

        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        queryClient.setQueryData(['sessions'], { sessions: [{ id: 'seeded' }] })
        saveAskUserQuestionDraft('session-1:tool-1', {
            step: 0,
            selectedByQuestion: [[0]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'draft',
        })

        render(
            <I18nProvider>
                <QueryClientProvider client={queryClient}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )

        await waitFor(() => expect(screen.getByTestId('shell')).toBeInTheDocument())

        expect(queryClient.getQueryData(['sessions'])).toEqual({ sessions: [{ id: 'seeded' }] })
        expect(getAskUserQuestionDraft('session-1:tool-1')).toEqual({
            step: 0,
            selectedByQuestion: [[0]],
            otherSelectedByQuestion: [false],
            otherTextByQuestion: [''],
            fallbackText: 'draft',
        })
        expect(localStorage.getItem('hapi:last-identity:http://hub.test')).toBeNull()
        expect(sessionStorage.getItem('hapi:last-identity:http://hub.test')).toBeNull()
    })
})
