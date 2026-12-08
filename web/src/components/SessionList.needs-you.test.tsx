import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { filterNeedsYouSessionsOnly, SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    localStorage.clear()
})

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        metadata: null,
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        model: null,
        effort: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        ...overrides,
    }
}

type SelectHandler = (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void

function renderList(sessions: SessionSummary[], onSelect: SelectHandler = vi.fn(), selectedSessionId: string | null = null) {
    return render(
        <QueryClientProvider
            client={new QueryClient({
                defaultOptions: {
                    queries: { retry: false },
                    mutations: { retry: false },
                },
            })}
        >
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={selectedSessionId}
                        onSelect={onSelect}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('filterNeedsYouSessionsOnly', () => {
    it('keeps active sessions with pending requests and the selected session', () => {
        const sessions = [
            makeSession({ id: 'waiting-active', active: true, pendingRequestsCount: 1 }),
            makeSession({ id: 'waiting-inactive', active: false, pendingRequestsCount: 2 }),
            makeSession({ id: 'working-only', active: true, thinking: true, pendingRequestsCount: 0 }),
            makeSession({ id: 'selected-quiet', active: true, pendingRequestsCount: 0 }),
        ]
        expect(filterNeedsYouSessionsOnly(sessions, 'selected-quiet').map((s) => s.id)).toEqual([
            'waiting-active',
            'selected-quiet',
        ])
        expect(filterNeedsYouSessionsOnly(sessions, null).map((s) => s.id)).toEqual(['waiting-active'])
    })
})

describe('SessionList Needs you filter', () => {
    it('lists waiting sessions and groups with waiting members across projects, and opens rows at their pending request', () => {
        const sessions = [
            makeSession({
                id: 'alpha-wait',
                active: true,
                thinking: false,
                updatedAt: 500,
                metadata: { path: '/work/alpha', name: 'Alpha approval', flavor: 'claude' },
                pendingRequestsCount: 1,
                pendingRequestKinds: ['permission'],
                pendingRequests: [{ id: 'perm-alpha', kind: 'permission', tool: 'Bash', since: 1 }],
            }),
            makeSession({
                id: 'alpha-quiet',
                active: true,
                thinking: true,
                updatedAt: 450,
                metadata: { path: '/work/alpha', name: 'Alpha working', flavor: 'claude' },
            }),
            makeSession({
                id: 'beta-leader',
                active: true,
                thinking: false,
                updatedAt: 400,
                metadata: { path: '/work/beta', name: 'Beta leader', flavor: 'claude' },
            }),
            makeSession({
                id: 'beta-member-wait',
                active: true,
                thinking: false,
                updatedAt: 350,
                metadata: { path: '/work/beta', name: 'Beta waiting member', flavor: 'claude', groupLeaderId: 'beta-leader' },
                pendingRequestsCount: 1,
                pendingRequestKinds: ['input'],
                pendingRequests: [{ id: 'ask-beta', kind: 'input', tool: 'AskUserQuestion', since: 2 }],
            }),
            makeSession({
                id: 'beta-member-quiet',
                active: true,
                thinking: true,
                updatedAt: 340,
                metadata: { path: '/work/beta', name: 'Beta quiet member', flavor: 'claude', groupLeaderId: 'beta-leader' },
            }),
            makeSession({
                id: 'gamma-quiet',
                active: true,
                thinking: false,
                updatedAt: 300,
                metadata: { path: '/work/gamma', name: 'Gamma idle', flavor: 'codex' },
            }),
        ]
        const onSelect = vi.fn<SelectHandler>()
        renderList(sessions, onSelect)

        // Open Sort and filter menu and enable Needs you.
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        const needsYouItem = screen.getByRole('menuitemcheckbox', { name: /^Needs you/ })
        expect(needsYouItem).toHaveAttribute('aria-checked', 'false')
        // The count is part of the name, as it is on the machine rows.
        expect(needsYouItem).toHaveAccessibleName('Needs you (2)')
        fireEvent.click(needsYouItem)
        expect(needsYouItem).toHaveAttribute('aria-checked', 'true')

        // Cross-project waiting rows & groups are shown and expanded; quiet ones are hidden.
        expect(screen.getByRole('button', { name: /Alpha approval/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Alpha working/ })).toBeNull()
        expect(screen.getByRole('button', { name: /Beta leader/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Beta waiting member/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Beta quiet member/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /Gamma idle/ })).toBeNull()

        // Clicking anywhere on a waiting row opens it directly at its first pending request.
        fireEvent.click(screen.getByRole('button', { name: /Alpha approval/ }))
        expect(onSelect).toHaveBeenLastCalledWith('alpha-wait', undefined, undefined, 'perm-alpha')

        fireEvent.click(screen.getByRole('button', { name: /Beta waiting member/ }))
        expect(onSelect).toHaveBeenLastCalledWith('beta-member-wait', undefined, undefined, 'ask-beta')

        // Clicking the non-waiting leader container opens it normally without a request id.
        fireEvent.click(screen.getByRole('button', { name: /Beta leader/ }))
        expect(onSelect.mock.calls.at(-1)?.[0]).toBe('beta-leader')
        expect(onSelect.mock.calls.at(-1)?.[3]).toBeUndefined()

        // Reset to default clears the filter and restores ordinary row clicks.
        fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to default' }))
        expect(screen.getByRole('button', { name: /Gamma idle/ })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: /Alpha approval/ }))
        expect(onSelect.mock.calls.at(-1)?.[0]).toBe('alpha-wait')
        expect(onSelect.mock.calls.at(-1)?.[3]).toBeUndefined()
    })

    it('shows the empty filter state when nothing needs attention', () => {
        renderList([
            makeSession({ id: 'idle-1', active: true, updatedAt: 100, metadata: { path: '/work/a', name: 'Quiet' } }),
        ])
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Needs you' }))
        expect(screen.queryByRole('button', { name: /Quiet/ })).toBeNull()
        expect(screen.getByText('No sessions match your filters.')).toBeInTheDocument()
    })
})
