import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast } from '@/lib/toast-context'
import { DissolveGroupDialog } from './DissolveGroupDialog'

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id,
        active: true,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        createdAt: 0,
        metadata: { path: '/repo', flavor: 'claude' },
        ...overrides,
    } as SessionSummary
}

const leader = makeSession('leader', { metadata: { path: '/repo', name: 'Release leader', flavor: 'claude' } })
const memberA = makeSession('member-a', {
    metadata: { path: '/repo', name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
})
const memberB = makeSession('member-b', {
    metadata: { path: '/repo', name: 'Update docs', flavor: 'claude', groupLeaderId: 'leader' },
})

function archiving(session: SessionSummary): SessionSummary {
    return {
        ...session,
        active: false,
        metadata: { ...session.metadata!, lifecycleState: 'archived' },
    }
}

function ToastList() {
    const { toasts } = useToast()
    return <>{toasts.map(toast => <div key={toast.id} role="alert">{toast.title}: {toast.body}</div>)}</>
}

function renderDialog(options: {
    members?: SessionSummary[]
    archiveSession: (id: string, groupLeaderId?: string | null) => Promise<void>
    getSessions?: () => Promise<{ sessions: SessionSummary[] }>
}) {
    const archiveSession = vi.fn(options.archiveSession)
    const getSessions = vi.fn(options.getSessions ?? (async () => ({ sessions: [leader, memberA, memberB] })))
    const api = {
        archiveSession,
        getSessions,
        getReadStateScope: () => 'test',
    } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const onClose = vi.fn()
    const dialog = (members: SessionSummary[], currentLeader = leader) => (
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <DissolveGroupDialog
                        leader={currentLeader}
                        members={members}
                        leaderTitle="Release leader"
                        api={api}
                        onClose={onClose}
                    />
                    <ToastList />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    const { rerender } = render(dialog(options.members ?? [memberA, memberB]))
    const setSessions = (members: SessionSummary[], currentLeader?: SessionSummary) => rerender(dialog(members, currentLeader))
    return { archiveSession, getSessions, onClose, setSessions }
}

beforeEach(() => {
    localStorage.clear()
})

afterEach(() => {
    cleanup()
    localStorage.clear()
})

describe('DissolveGroupDialog', () => {
    it('closes when another client stops everything it would archive', () => {
        const { setSessions, onClose } = renderDialog({ archiveSession: async () => {} })
        setSessions([archiving(memberA), archiving(memberB)], leader)
        expect(onClose).not.toHaveBeenCalled()
        setSessions([archiving(memberA), archiving(memberB)], archiving(leader))
        expect(onClose).toHaveBeenCalled()
    })

    it('archives members only while in this group and the leader only while in no group', async () => {
        const archivedIds = new Set<string>()
        const { archiveSession, onClose } = renderDialog({
            archiveSession: async (id) => { archivedIds.add(id) },
            getSessions: async () => ({
                sessions: [leader, memberA, memberB].map(session =>
                    archivedIds.has(session.id) ? archiving(session) : session
                ),
            }),
        })

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())

        expect(archiveSession.mock.calls).toEqual([
            ['member-a', 'leader'],
            ['member-b', 'leader'],
            ['leader', null],
        ])
    })

    it('treats group_changed as already left, clears its retry and still archives the leader', async () => {
        const body = JSON.stringify({ error: 'Session is no longer in this group', code: 'group_changed' })
        const { archiveSession, onClose } = renderDialog({
            archiveSession: async (id) => {
                if (id === 'member-a') {
                    throw new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'group_changed', body)
                }
            },
            getSessions: async () => ({ sessions: [leader] }),
        })

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())

        expect(archiveSession.mock.calls).toEqual([
            ['member-a', 'leader'],
            ['member-b', 'leader'],
            ['leader', null],
        ])
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')).toBe('{}')
    })

    it('leaves a leader that moved into another group running', async () => {
        const body = JSON.stringify({ error: 'Session group changed', code: 'group_changed' })
        const { archiveSession, onClose } = renderDialog({
            archiveSession: async (id, groupLeaderId) => {
                if (id === 'leader' && groupLeaderId === null) {
                    throw new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'group_changed', body)
                }
            },
            getSessions: async () => ({ sessions: [leader] }),
        })

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())

        expect(archiveSession).toHaveBeenLastCalledWith('leader', null)
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        expect(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')).toBe('{}')
    })

    it.each([false, true])('owes a refused leader a retry only if it did before: %s', async (owed) => {
        if (owed) localStorage.setItem('hapi.dissolve-unconfirmed.v1:test', JSON.stringify({ leader: ['leader'] }))
        const body = JSON.stringify({ error: 'A member of this group is still running', code: 'group_members_running' })
        const { onClose } = renderDialog({
            archiveSession: async (id) => {
                if (id === 'leader') throw new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'group_members_running', body)
            },
            getSessions: async () => ({ sessions: [leader] }),
        })

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())

        expect(await screen.findByRole('alert', { hidden: true })).toBeInTheDocument()
        expect(JSON.parse(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')!)).toEqual(owed ? { leader: ['leader'] } : {})
    })

    it('archives only the sessions it counted when it opened', async () => {
        const late = makeSession('late', { metadata: { path: '/repo', name: 'Late', flavor: 'claude', groupLeaderId: 'leader' } })
        const { archiveSession, onClose, setSessions } = renderDialog({
            archiveSession: async () => {},
            getSessions: async () => ({ sessions: [leader, late] }),
        })
        const before = screen.getByRole('dialog').textContent
        expect(before).toContain('3')

        // Another browser moves a running session into the group.
        setSessions([memberA, memberB, late])
        expect(screen.getByRole('dialog').textContent).toBe(before)
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())

        // The leader keeps running for the member it still has.
        expect(archiveSession.mock.calls).toEqual([['member-a', 'leader'], ['member-b', 'leader']])
    })

    it('keeps the leader running on any other member error', async () => {
        const { archiveSession, getSessions, onClose } = renderDialog({
            archiveSession: async (id) => {
                if (id === 'member-a') throw new Error('runner reports the session is still alive')
            },
        })

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())

        expect(archiveSession.mock.calls).toEqual([
            ['member-a', 'leader'],
            ['member-b', 'leader'],
        ])
        expect(getSessions).not.toHaveBeenCalled()
        expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent('1 of 2 members not archived')
        expect(JSON.parse(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')!)).toEqual({
            leader: ['member-a'],
        })
    })
})
