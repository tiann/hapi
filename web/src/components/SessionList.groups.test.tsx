import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

const PROJECT_PATH = '/work/proj'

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

function groupSessions(memberOverrides: Partial<SessionSummary> = {}): SessionSummary[] {
    return [
        makeSession({
            id: 'leader',
            active: true,
            updatedAt: 300,
            metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
        }),
        makeSession({
            id: 'member-a',
            active: true,
            updatedAt: 200,
            metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
            ...memberOverrides,
        }),
        makeSession({
            id: 'member-b',
            active: true,
            updatedAt: 100,
            metadata: { path: '/work/other', name: 'Update docs', flavor: 'claude', groupLeaderId: 'leader' },
        }),
    ]
}

function renderList(sessions: SessionSummary[], selectedSessionId: string | null = null) {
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
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader={false}
                        api={null}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('SessionList session groups', () => {
    it('folds members under their leader and opens them on request', () => {
        renderList(groupSessions())

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Fix login/ })).not.toBeInTheDocument()
        // The member in another directory does not get a folder of its own.
        expect(screen.queryByTitle('/work/other')).not.toBeInTheDocument()

        const toggle = screen.getByRole('button', { name: /Members \(2\)/ })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(toggle)

        const members = within(screen.getByTestId('session-group-members'))
        expect(members.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(members.getByRole('button', { name: /Update docs/ })).toBeInTheDocument()
        // A member working elsewhere says where.
        expect(members.getByText('work/other')).toBeInTheDocument()
    })

    it('reports members that wait on the operator on the folded leader', () => {
        renderList(groupSessions({ pendingRequestsCount: 1, pendingRequestKinds: ['permission'] }))

        expect(screen.getByRole('button', { name: /Members \(2\).*1 waiting/ })).toBeInTheDocument()
    })

    it('keeps the leader as the container of a member that matches a search', () => {
        renderList(groupSessions())

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /Members \(1\)/ })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Update docs/ })).not.toBeInTheDocument()
    })

    it('opens the member list that holds the selected session', () => {
        renderList(groupSessions(), 'member-a')

        expect(screen.getByRole('button', { name: /Members \(2\)/ })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
    })
})
