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

    it('floats a waiting member into Blocked instead of reporting it as waiting on the folded leader (#2730)', () => {
        renderList(groupSessions({ pendingRequestsCount: 1, pendingRequestKinds: ['permission'] }))

        // A pending permission request is one of the things sessionIsBlocked
        // counts, so member-a is both a group member and blocked — it
        // floats to Blocked with its own direct visibility there, rather
        // than staying nested under the leader behind a "waiting" badge.
        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        const toggle = screen.getByRole('button', { name: /^Members/ })
        expect(toggle).toHaveTextContent('Members (1)')
        expect(toggle).not.toHaveTextContent(/waiting/)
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

    it('shows a matching member even after its list was folded by hand', () => {
        renderList(groupSessions())
        const toggle = () => screen.getByRole('button', { name: /^Members/ })
        fireEvent.click(toggle())
        fireEvent.click(toggle())
        expect(toggle()).toHaveAttribute('aria-expanded', 'false')

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()

        // A fold made during the search does not outlive it.
        // (Folded rows stay mounted until the close transition ends.)
        fireEvent.click(toggle())
        expect(toggle()).toHaveAttribute('aria-expanded', 'false')
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'docs' } })
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: '' } })
        expect(toggle()).toHaveAttribute('aria-expanded', 'false')
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })
        expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    })

    it('ranks a leader by its best matching member', () => {
        renderList([
            // Weak match: the query only appears in the path.
            makeSession({ id: 'path-only', updatedAt: 900, metadata: { path: PROJECT_PATH + '/zebra', name: 'Unrelated', flavor: 'claude' } }),
            makeSession({ id: 'leader', updatedAt: 300, metadata: { path: PROJECT_PATH + '/zebra', name: 'Release leader', flavor: 'claude' } }),
            makeSession({ id: 'weak-member', updatedAt: 800, metadata: { path: PROJECT_PATH + '/zebra', name: 'Other work', flavor: 'claude', groupLeaderId: 'leader' } }),
            makeSession({ id: 'exact-member', updatedAt: 100, metadata: { path: PROJECT_PATH + '/zebra', name: 'zebra', flavor: 'claude', groupLeaderId: 'leader' } }),
        ])

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'zebra' } })

        const rows = screen.getAllByRole('button')
            .map(row => row.closest('[data-session-row-id]')?.getAttribute('data-session-row-id'))
            .filter((id, index, all): id is string => Boolean(id) && all.indexOf(id) === index)
        expect(rows).toEqual(['leader', 'exact-member', 'weak-member', 'path-only'])
    })

    it('keeps a quiet leader in the folder preview while a member waits on the operator, and surfaces the member in Blocked (#2730)', () => {
        localStorage.setItem('hapi-session-preview-limit', '1')
        const waiting = { active: true, pendingRequestsCount: 1, pendingRequestKinds: ['permission' as const] }
        renderList([
            makeSession({ id: 'newer', active: true, updatedAt: 900, metadata: { path: PROJECT_PATH, name: 'Newer row', flavor: 'claude' } }),
            makeSession({ id: 'leader', updatedAt: 300, metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' } }),
            makeSession({ id: 'member', updatedAt: 100, ...waiting, metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' } }),
        ])

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        // The member is now blocked (a pending permission request), so it
        // floats to Blocked with its own visibility instead of leaving a
        // "waiting" badge nested under the leader — there is no fold toggle
        // at all once its only member has floated away.
        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /^Members/ })).not.toBeInTheDocument()
    })

    it('opens the folder of an inactive leader whose member is active', () => {
        renderList([
            makeSession({ id: 'leader', updatedAt: 300, metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' } }),
            makeSession({ id: 'member', active: true, updatedAt: 100, metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' } }),
        ])

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
    })

    it('lists a project-pinned member before newer members', () => {
        const sessions = groupSessions()
        sessions[2] = { ...sessions[2]!, pinned: true }
        renderList(sessions)

        fireEvent.click(screen.getByRole('button', { name: /^Members/ }))

        const rows = within(screen.getByTestId('session-group-members')).getAllByRole('button')
            .map(row => row.closest('[data-session-row-id]')?.getAttribute('data-session-row-id'))
            .filter((id, index, all): id is string => Boolean(id) && all.indexOf(id) === index)
        expect(rows).toEqual(['member-b', 'member-a'])
    })

    it('opens the member list that holds the selected session', () => {
        renderList(groupSessions(), 'member-a')

        expect(screen.getByRole('button', { name: /Members \(2\)/ })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
    })

    it('keeps a blocked leader\'s non-blocked members reachable in the Blocked section (#2730)', () => {
        renderList([
            makeSession({
                id: 'leader',
                active: false,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
            makeSession({
                id: 'member-a',
                active: true,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
            }),
        ])

        // The leader floats to Blocked rather than rendering in its usual
        // spot — but its own member is not blocked and must still be
        // reachable, not silently dropped from the tree.
        const blocked = within(screen.getByTestId('blocked-section'))
        expect(blocked.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        const toggle = blocked.getByRole('button', { name: /Members \(1\)/ })
        fireEvent.click(toggle)
        expect(blocked.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
    })

    it('excludes a blocked member from its non-blocked leader\'s nested list (#2730)', () => {
        renderList([
            makeSession({
                id: 'leader',
                active: true,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
            }),
            makeSession({
                id: 'member-a',
                active: false,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        // The blocked member renders once, in Blocked — not a second time
        // nested under its leader, and the leader's own member count
        // reflects only the member still actually nested there.
        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /^Members/ })).not.toBeInTheDocument()
    })
})
