import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { markSessionSeen } from '@/lib/sessionLastSeen'
import { SessionList } from './SessionList'

afterEach(() => cleanup())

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
        contentRevision: overrides.updatedAt ?? 0,
        ...overrides
    }
}

function renderWithProviders(children: ReactNode) {
    return render(
        <QueryClientProvider client={new QueryClient({
            defaultOptions: {
                queries: { retry: false },
                mutations: { retry: false },
            }
        })}>
            <ToastProvider>
                <I18nProvider>{children}</I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function renderSessionList(sessions: SessionSummary[], headerActions?: ReactNode, api: ApiClient | null = null) {
    return renderWithProviders(
        <SessionList
            sessions={sessions}
            selectedSessionId={null}
            onSelect={vi.fn()}
            onNewSession={vi.fn()}
            onRefresh={vi.fn()}
            isLoading={false}
            renderHeader
            headerActions={headerActions}
            api={api}
        />
    )
}

function seedReads(values: Record<string, number>) {
    for (const [id, revision] of Object.entries(values)) markSessionSeen(id, revision)
}

describe('SessionList unread visibility', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    it('hides unread rows on first load, after collapsing, and on remount', () => {
        seedReads({ read: 1000, unread: 1000 })
        const sessions = [
            makeSession({ id: 'read', updatedAt: 1000, metadata: { path: '/work/quiet', name: 'Read row' } }),
            makeSession({ id: 'unread', updatedAt: 2000, metadata: { path: '/work/quiet', name: 'Unread row' } })
        ]

        const first = renderSessionList(sessions)
        expect(screen.getByTitle('/work/quiet')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('button', { name: /Unread row/ })).toBeNull()
        fireEvent.click(screen.getByTitle('/work/quiet'))
        expect(screen.getByRole('button', { name: /Read row/ })).toBeInTheDocument()
        const unreadRow = screen.getByRole('button', { name: /Unread row/ })

        fireEvent.click(screen.getByTitle('/work/quiet'))
        const panel = unreadRow.closest('.collapsible-panel')!
        expect(panel).not.toHaveAttribute('data-open')
        fireEvent.transitionEnd(panel)
        expect(screen.queryByRole('button', { name: /Unread row/ })).toBeNull()
        fireEvent.click(screen.getByTitle('/work/quiet'))
        expect(screen.getByRole('button', { name: /Unread row/ })).toBeInTheDocument()
        first.unmount()
        renderSessionList(sessions)
        expect(screen.queryByRole('button', { name: /Unread row/ })).toBeNull()
    })

    it.each([false, true])('restores an explicit fold after reload, isolated by account (unread lens: %s)', unread => {
        localStorage.setItem('hapi-session-list-unread-only', String(unread))
        const sessions = [makeSession({ id: 'busy', active: true, updatedAt: 42, metadata: { path: '/work/busy', name: 'Busy row' } })]
        const api = (ns: string) => ({ getReadStateScope: () => ns } as ApiClient)
        const first = renderSessionList(sessions, undefined, api('a'))
        fireEvent.click(screen.getByTitle('/work/busy'))
        first.unmount()
        const second = renderSessionList(sessions, undefined, api('a'))
        expect(screen.queryByText('Busy row')).toBeNull()
        second.unmount()
        renderSessionList(sessions, undefined, api('b'))
        expect(screen.getByText('Busy row')).toBeInTheDocument()
    })

    it('shows nothing under a collapsed project once everything is read', () => {
        seedReads({ read: 1000 })
        renderSessionList([
            makeSession({ id: 'read', updatedAt: 1000, metadata: { path: '/work/quiet', name: 'Read row' } })
        ])

        expect(screen.queryByRole('button', { name: /Read row/ })).toBeNull()
        expect(screen.queryByTestId('project-group-unread-dot')).toBeNull()
        expect(screen.queryByTestId('project-group-attention-dot')).toBeNull()
    })

    it('shows an unread or attention indicator dot on collapsed project headers only', () => {
        seedReads({ read: 1000, unread: 1000 })
        renderSessionList([
            makeSession({ id: 'unread', updatedAt: 2000, metadata: { path: '/work/unread-proj', name: 'Unread row' } }),
            makeSession({
                id: 'pending',
                active: true,
                pendingRequestsCount: 1,
                pendingRequestKinds: ['permission'],
                updatedAt: 2000,
                metadata: { path: '/work/pending-proj', name: 'Pending row' }
            })
        ])

        const unreadHeader = screen.getByTitle('/work/unread-proj')
        expect(unreadHeader).toHaveAttribute('aria-expanded', 'false')
        expect(unreadHeader.querySelector('[data-testid="project-group-unread-dot"]')).not.toBeNull()
        fireEvent.click(unreadHeader)
        expect(unreadHeader.querySelector('[data-testid="project-group-unread-dot"]')).toBeNull()

        // A lone session with a pending permission request is blocked (#1717)
        // and floats out of its directory group into the Blocked section on
        // its own, so the project header behind it has nothing left to
        // expand or flag — the attention signal already lives in Blocked.
        const pendingHeader = screen.getByTitle('/work/pending-proj')
        expect(pendingHeader).not.toHaveAttribute('aria-expanded')
        expect(pendingHeader.querySelector('[data-testid="project-group-attention-dot"]')).toBeNull()
        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Pending row/ })).toBeInTheDocument()
    })
})

describe('SessionList unread visibility setting off', () => {
    beforeEach(() => {
        localStorage.clear()
        localStorage.setItem('hapi-keep-unread-sessions-visible', 'false')
    })

    it('folds a collapsed project completely, with no unread peek', () => {
        seedReads({ read: 1000, unread: 1000 })
        renderSessionList([
            makeSession({ id: 'read', updatedAt: 1000, metadata: { path: '/work/quiet', name: 'Read row' } }),
            makeSession({ id: 'unread', updatedAt: 2000, metadata: { path: '/work/quiet', name: 'Unread row' } })
        ])

        expect(screen.queryByRole('button', { name: /Unread row/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /Read row/ })).toBeNull()
    })

    it('applies the preview limit to unread rows', () => {
        const sessions = Array.from({ length: 10 }, (_, i) => makeSession({
            id: `s${i}`,
            active: true,
            updatedAt: 1000 - i,
            metadata: { path: '/work/busy', name: `Row ${i}` }
        }))
        // The oldest row is the only unread one: it would normally be forced visible.
        seedReads(Object.fromEntries(sessions.map(s => [s.id, s.id === 's9' ? 0 : 1000])))
        renderSessionList(sessions)

        expect(screen.queryByRole('button', { name: /Row 9/ })).toBeNull()
        expect(screen.getByRole('button', { name: /Row 0/ })).toBeInTheDocument()
    })
})

describe('SessionList toolbar order', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    const slotIds = () => Array.from(document.querySelectorAll('[data-testid^="session-toolbar-slot-"]'))
        .map(node => node.getAttribute('data-testid')?.replace('session-toolbar-slot-', ''))

    it('groups list controls, then New, then navigation, with mark all read last', () => {
        seedReads({ unread: 1000 })
        renderSessionList(
            [makeSession({ id: 'unread', updatedAt: 2000, metadata: { path: '/work/unread', name: 'Unread' } })],
            <button type="button">Settings</button>
        )

        expect(slotIds()).toEqual(['view', 'new', 'header-actions', 'mark-all'])
    })

    it('keeps the other controls in place when there is nothing unread', () => {
        seedReads({ read: 1000 })
        renderSessionList(
            [makeSession({ id: 'read', updatedAt: 1000, metadata: { path: '/work/read', name: 'Read' } })],
            <button type="button">Settings</button>
        )

        expect(slotIds()).toEqual(['view', 'new', 'header-actions'])
    })
})
