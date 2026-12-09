// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { getAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { getQueuedEditRecovery } from '@/lib/queued-edit-recovery'

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { api } = useAppContext()
        return <button type="button" onClick={() => void api.getSessions().catch(() => {})}>Fetch Sessions</button>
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

function fakeJwt(sub: string): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid: 1, ns: 'default', authMethod: 'cloudflareAccess',
        cfAccessSub: sub, cfAccessEmail: `${sub}@example.com`,
        exp: Math.floor(Date.now() / 1000) + 3600
    })}.signature`
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('App — transient in-flight drafts on identity change', () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('drops another account\'s question answers and queued-edit recovery on an account switch', async () => {
        sessionStorage.setItem('hapi:ask-user-question-drafts', JSON.stringify({
            'shared:tool-1': {
                step: 1, selectedByQuestion: [[0]], otherSelectedByQuestion: [false],
                otherTextByQuestion: [''], fallbackText: 'alice answer'
            }
        }))
        sessionStorage.setItem('hapi:queued-edit-recovery', JSON.stringify({
            shared: {
                id: 'edit-1', text: 'alice queued edit', pendingSchedule: null,
                composerTextAtEdit: '', pendingScheduleAtEdit: null
            }
        }))

        let activeJwt = fakeJwt('alice')
        let rejectNextSessions = false
        vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
            const path = new URL(String(url), window.location.href).pathname
            if (path === '/api/auth/methods') return jsonResponse({ cloudflareAccess: true })
            if (path === '/api/auth/cloudflare') return jsonResponse({ token: activeJwt, user: { id: 1, firstName: 'Web User' } })
            if (path === '/api/sessions') {
                if (rejectNextSessions) {
                    rejectNextSessions = false
                    return jsonResponse({ error: 'Invalid token' }, 401)
                }
                return jsonResponse({ sessions: [] })
            }
            if (path === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        render(
            <I18nProvider>
                <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )
        await waitFor(() => expect(screen.getByRole('button', { name: 'Fetch Sessions' })).toBeInTheDocument())

        activeJwt = fakeJwt('bob')
        rejectNextSessions = true
        await act(async () => { screen.getByRole('button', { name: 'Fetch Sessions' }).click() })
        await waitFor(() => {
            expect(getAskUserQuestionDraft('shared:tool-1')).toBeNull()
            expect(getQueuedEditRecovery('shared')).toBeNull()
        })
    })
})
