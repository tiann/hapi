import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { Machine, SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import { MoveToGroupDialog } from './MoveToGroupDialog'
import { prepareSidebarSessions } from './SessionList'

const mocks = vi.hoisted(() => ({
    sessions: [] as SessionSummary[],
    machines: [] as Machine[],
}))

vi.mock('@/hooks/queries/useSessions', () => ({
    useSessions: () => ({ sessions: mocks.sessions, isLoading: false, error: null, refetch: vi.fn() }),
}))

vi.mock('@/hooks/queries/useMachines', () => ({
    useMachines: () => ({ machines: mocks.machines, isLoading: false, listState: 'ready', error: null, refetch: vi.fn() }),
}))

function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id,
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: 0,
        createdAt: 0,
        metadata: null,
        ...overrides,
    } as SessionSummary
}

const current = makeSession('me', {
    createdAt: 100,
    metadata: { path: '/work/proj', name: 'Fix login', flavor: 'claude' },
})

function makeTargets() {
    return [
        current,
        makeSession('leader-a', {
            createdAt: 300,
            metadata: { path: '/work/alpha', name: 'Alpha work', flavor: 'claude', machineId: 'machine-a' },
        }),
        makeSession('member-a', {
            createdAt: 50,
            metadata: { path: '/work/alpha', name: 'Alpha child', flavor: 'claude', groupLeaderId: 'leader-a' },
        }),
        makeSession('beta', {
            createdAt: 200,
            metadata: { path: '/work/beta', name: 'Beta docs', flavor: 'claude' },
        }),
        makeSession('archived', {
            createdAt: 900,
            metadata: { path: '/work/old', name: 'Old work', flavor: 'claude', lifecycleState: 'archived' },
        }),
        // Never used, so the session list does not show it.
        makeSession('empty', { createdAt: 950, metadata: { path: '/work/empty', flavor: 'claude' } }),
    ]
}

function renderDialog(options: {
    sessions?: SessionSummary[]
    changeSessionGroup?: (sessionId: string, request: unknown) => Promise<unknown>
} = {}) {
    mocks.sessions = options.sessions ?? makeTargets()
    const changeSessionGroup = vi.fn(options.changeSessionGroup ?? (async () => ({ ok: true, groupLeaderId: 'leader-a' })))
    const api = { changeSessionGroup } as unknown as ApiClient
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const invalidateQueries = vi.spyOn(client, 'invalidateQueries')
    const onClose = vi.fn()
    const view = render(
        <QueryClientProvider client={client}>
            <I18nProvider>
                <MoveToGroupDialog session={current} api={api} listSessions={prepareSidebarSessions} onClose={onClose} />
            </I18nProvider>
        </QueryClientProvider>
    )
    return { ...view, changeSessionGroup, invalidateQueries, onClose }
}

beforeEach(() => {
    localStorage.clear()
    mocks.machines = [{ id: 'machine-a', metadata: { displayName: 'Build box', host: 'build.local' } } as Machine]
})

afterEach(() => {
    cleanup()
    localStorage.clear()
})

describe('MoveToGroupDialog', () => {
    it('shows candidates with their title, directory, machine and member count, and filters by title or directory', async () => {
        const { changeSessionGroup, invalidateQueries, onClose } = renderDialog()
        const dialog = screen.getByRole('dialog')

        const alpha = within(dialog).getByRole('button', { name: /Alpha work/ })
        expect(alpha).toHaveTextContent('/work/alpha')
        expect(alpha).toHaveTextContent('Build box')
        expect(alpha).toHaveTextContent('1 member')
        const beta = within(dialog).getByRole('button', { name: /Beta docs/ })
        expect(beta).toHaveTextContent('/work/beta')
        expect(beta).not.toHaveTextContent('member')
        expect(within(dialog).queryByRole('button', { name: /Old work/ })).not.toBeInTheDocument()
        expect(within(dialog).queryByRole('button', { name: /work\/empty/ })).not.toBeInTheDocument()

        const search = within(dialog).getByRole('searchbox', { name: 'Search by title or directory' })
        fireEvent.change(search, { target: { value: 'beta' } })
        expect(within(dialog).getByRole('button', { name: /Beta docs/ })).toBeInTheDocument()
        expect(within(dialog).queryByRole('button', { name: /Alpha work/ })).not.toBeInTheDocument()

        fireEvent.change(search, { target: { value: '/work/alpha' } })
        expect(within(dialog).getByRole('button', { name: /Alpha work/ })).toBeInTheDocument()
        expect(within(dialog).queryByRole('button', { name: /Beta docs/ })).not.toBeInTheDocument()

        fireEvent.click(within(dialog).getByRole('button', { name: /Alpha work/ }))
        expect(changeSessionGroup).toHaveBeenCalledWith('me', { action: 'join', leaderId: 'leader-a' })
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })
    })

    it('stays open with the reason when the move is refused', async () => {
        const body = JSON.stringify({ error: 'That session cannot lead a group', code: 'group_leader_invalid' })
        const { onClose } = renderDialog({
            changeSessionGroup: async () => {
                throw new ApiError(`HTTP 409 Conflict: ${body}`, 409, 'group_leader_invalid', body)
            },
        })

        const dialog = screen.getByRole('dialog')
        const alpha = within(dialog).getByRole('button', { name: /Alpha work/ })
        fireEvent.click(alpha)

        expect(await within(dialog).findByRole('alert')).toHaveTextContent('That session cannot lead a group')
        expect(onClose).not.toHaveBeenCalled()
        expect(screen.getByRole('dialog')).toBeInTheDocument()
        await waitFor(() => expect(alpha).toBeEnabled())
    })

    it('disables the rows while the move is being sent', async () => {
        const pending = Promise.withResolvers<unknown>()
        const { onClose } = renderDialog({ changeSessionGroup: () => pending.promise })

        const dialog = screen.getByRole('dialog')
        const alpha = within(dialog).getByRole('button', { name: /Alpha work/ })
        const beta = within(dialog).getByRole('button', { name: /Beta docs/ })
        fireEvent.click(alpha)

        expect(alpha).toBeDisabled()
        expect(beta).toBeDisabled()
        // Closing now would hide a refusal.
        fireEvent.keyDown(dialog, { key: 'Escape' })
        expect(onClose).not.toHaveBeenCalled()
        pending.resolve({ ok: true, groupLeaderId: 'leader-a' })
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    })

    it('shows an empty state when there is nowhere to move and when the search matches nothing', () => {
        const view = renderDialog({ sessions: [current] })
        const dialog = screen.getByRole('dialog')
        expect(within(dialog).getByText('No groups available.')).toBeInTheDocument()
        view.unmount()

        renderDialog()
        const next = screen.getByRole('dialog')
        fireEvent.change(within(next).getByRole('searchbox', { name: 'Search by title or directory' }), {
            target: { value: 'nothing-matches' },
        })
        expect(within(next).getByText('No matching groups.')).toBeInTheDocument()
    })
})
