// @vitest-environment-options { "url": "http://hub.test/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { useAppContext } from '@/lib/app-context'
import { getAskUserQuestionDraft } from '@/lib/ask-user-question-drafts'
import { getQueuedEditRecovery } from '@/lib/queued-edit-recovery'
import { queryClient } from '@/lib/query-client'
import { writeLastIdentityKey } from '@/lib/identity-switch'

vi.mock('@/lib/identity-switch', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/identity-switch')>()
    return { ...actual, reloadForIdentityChange: vi.fn() }
})

vi.mock('@tanstack/react-router', () => ({
    Outlet: () => {
        const { api } = useAppContext()
        return (
            <div data-testid="boot-store-state">
                <span data-testid="ask-draft">{getAskUserQuestionDraft('shared:tool-1')?.fallbackText ?? 'none'}</span>
                <span data-testid="edit-recovery">{getQueuedEditRecovery('shared')?.text ?? 'none'}</span>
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

function fakeJwt(sub: string, ns: string): string {
    const encode = (value: unknown) => btoa(JSON.stringify(value))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
        uid: 1, ns, authMethod: 'cloudflareAccess',
        cfAccessSub: sub, cfAccessEmail: `${sub}@example.com`,
        exp: Math.floor(Date.now() / 1000) + 3600
    })}.signature`
}

const ALICE_KEY = JSON.stringify(['cloudflareAccess', 'default', 'alice-sub', 'alice@example.com', '1'])

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('App — boot clears stores written for another identity', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-lang', 'en')
        sessionStorage.clear()
        queryClient.clear()
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()
        })))
    })

    afterEach(() => {
        cleanup()
        vi.unstubAllGlobals()
    })

    it('drops another account\'s question answers and queued-edit recovery before the app mounts', async () => {
        writeLastIdentityKey(HUB, ALICE_KEY)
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
        localStorage.setItem(`hapi_access_token::${HUB}`, fakeJwt('bob', 'work'))

        vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
            const path = new URL(String(url), window.location.href).pathname
            if (path === '/api/auth') return jsonResponse({ token: fakeJwt('bob', 'work'), user: { id: 1, firstName: 'Web User' } })
            if (path === '/api/sessions') return jsonResponse({ sessions: [] })
            if (path === '/health') return jsonResponse({ status: 'ok', protocolVersion: 1, capabilities: {} })
            return jsonResponse({ error: 'Not Found' }, 404)
        }))

        render(
            <I18nProvider>
                <QueryClientProvider client={queryClient}>
                    <App />
                </QueryClientProvider>
            </I18nProvider>,
        )
        await waitFor(() => expect(screen.getByTestId('boot-store-state')).toBeInTheDocument())

        expect(screen.getByTestId('ask-draft')).toHaveTextContent('none')
        expect(screen.getByTestId('edit-recovery')).toHaveTextContent('none')
        expect(getAskUserQuestionDraft('shared:tool-1')).toBeNull()
        expect(getQueuedEditRecovery('shared')).toBeNull()
    })
})
