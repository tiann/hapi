import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider, useToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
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

function renderList(
    sessions: SessionSummary[],
    selectedSessionId: string | null = null,
    onNewSessionInDirectory?: (args: { machineId: string | null; directory: string }) => void
) {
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
                        onNewSessionInDirectory={onNewSessionInDirectory}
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

        const toggle = screen.getByRole('button', { name: /2 members/ })
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
        // The summary is the leader row's own line, beside (not inside) its button.
        expect(toggle.closest('[data-session-row-id]')).toHaveAttribute('data-session-row-id', 'leader')
        expect(screen.getByRole('button', { name: /Release leader/ })).not.toContainElement(toggle)
        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'true')

        const members = within(screen.getByTestId('session-group-members'))
        expect(members.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(members.getByRole('button', { name: /Update docs/ })).toBeInTheDocument()
        // A member working elsewhere says where.
        expect(members.getByText('work/other')).toBeInTheDocument()
        // Members are single rows: no member carries a group line of its own.
        expect(screen.getAllByTestId('session-group-summary')).toHaveLength(1)

        fireEvent.click(toggle)
        expect(toggle).toHaveAttribute('aria-expanded', 'false')
    })

    it('floats a waiting member into Blocked instead of reporting it as waiting on the folded leader (#2730)', () => {
        renderList(groupSessions({ pendingRequestsCount: 1, pendingRequestKinds: ['permission'] }))

        // A pending permission request is one of the things sessionIsBlocked
        // counts, so member-a is both a group member and blocked — it
        // floats to Blocked with its own direct visibility there, rather
        // than staying nested under the leader behind a "waiting" badge.
        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        const toggle = screen.getByRole('button', { name: /1 member\b/ })
        expect(toggle).not.toHaveTextContent(/waiting/)
    })

    it('shows only the waiting member when Blocked only filters out its leader', () => {
        renderList(groupSessions({ pendingRequestsCount: 1, pendingRequestKinds: ['permission'] }))
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))

        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Release leader/ })).not.toBeInTheDocument()
        expect(screen.queryByTitle(PROJECT_PATH)).not.toBeInTheDocument()
    })

    it('restores a filtered leader only while a matching member still nests under it', () => {
        const [leader, blocked, other] = groupSessions({
            lastNotify: { status: 'blocked', note: 'Needs a decision', at: Date.now() },
        })
        const onNewSessionInDirectory = vi.fn()
        const docs = { ...other, metadata: { ...other.metadata!, name: 'Fix docs' } }
        renderList([leader, blocked, docs], null, onNewSessionInDirectory)
        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        const search = screen.getByPlaceholderText(/^Search title/)
        fireEvent.change(search, { target: { value: 'login' } })
        expect(screen.getAllByRole('button', { name: /Fix login/ })).toHaveLength(1)
        expect(screen.queryByRole('button', { name: /Release leader/ })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: `Copy: ${PROJECT_PATH}` })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'New session in this directory' }))
        expect(onNewSessionInDirectory).toHaveBeenCalledWith({ directory: PROJECT_PATH, machineId: null })

        fireEvent.change(search, { target: { value: 'Fix' } })
        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('session-group-members')).getByRole('button', { name: /Fix docs/ })).toBeInTheDocument()
        expect(screen.getAllByRole('button', { name: /Fix login/ })).toHaveLength(1)
    })

    it('keeps the leader as the container of a member that matches a search', () => {
        renderList(groupSessions())

        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        fireEvent.change(screen.getByPlaceholderText(/^Search title/), { target: { value: 'login' } })

        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /1 member\b/ })).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByRole('button', { name: /Fix login/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /Update docs/ })).not.toBeInTheDocument()
    })

    it('shows a matching member even after its list was folded by hand', () => {
        renderList(groupSessions())
        const toggle = () => screen.getByRole('button', { name: /\d+ members?\b/ })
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
        expect(screen.queryByRole('button', { name: /member/i })).not.toBeInTheDocument()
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

        fireEvent.click(screen.getByRole('button', { name: /\d+ members?\b/ }))

        const rows = within(screen.getByTestId('session-group-members')).getAllByRole('button')
            .map(row => row.closest('[data-session-row-id]')?.getAttribute('data-session-row-id'))
            .filter((id, index, all): id is string => Boolean(id) && all.indexOf(id) === index)
        expect(rows).toEqual(['member-b', 'member-a'])
    })

    it('opens the member list that holds the selected session', () => {
        renderList(groupSessions(), 'member-a')

        expect(screen.getByRole('button', { name: /2 members/ })).toHaveAttribute('aria-expanded', 'true')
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
        const toggle = blocked.getByRole('button', { name: /1 member\b/ })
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
        expect(screen.queryByRole('button', { name: /member/i })).not.toBeInTheDocument()
    })

    it('excludes a blocked member from a globally-pinned leader\'s own member count (#2730)', () => {
        renderList([
            makeSession({
                id: 'leader',
                globalPinned: true,
                active: true,
                updatedAt: 300,
                metadata: { path: PROJECT_PATH, name: 'Release leader', flavor: 'claude' },
            }),
            makeSession({
                id: 'member-a',
                active: true,
                updatedAt: 200,
                metadata: { path: PROJECT_PATH, name: 'Fix login', flavor: 'claude', groupLeaderId: 'leader' },
            }),
            makeSession({
                id: 'member-b',
                active: false,
                updatedAt: 100,
                metadata: { path: PROJECT_PATH, name: 'Update docs', flavor: 'claude', groupLeaderId: 'leader' },
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
            }),
        ])

        // The leader lives in Pinned, a row this family's own leaf does not
        // auto-merge coverage for — the blocked member's own exclusion must
        // apply to a pinned leader's summary just as it does everywhere else.
        const pinned = within(screen.getByTestId('pinned-section'))
        expect(pinned.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(pinned.getByRole('button', { name: /1 member\b/ })).toBeInTheDocument()
        expect(within(screen.getByTestId('blocked-section')).getByRole('button', { name: /Update docs/ })).toBeInTheDocument()
    })

    it('counts only the members the current filter shows', () => {
        localStorage.setItem('hapi-session-list-status', 'active')
        const archived = (session: SessionSummary): SessionSummary => ({
            ...session,
            active: false,
            metadata: { ...session.metadata!, lifecycleState: 'archived' },
        })
        const [leader, memberA, memberB] = groupSessions() as [SessionSummary, SessionSummary, SessionSummary]

        // Every member archived: no count for rows the Active view cannot show.
        const view = renderList([leader, archived(memberA), archived(memberB)])
        expect(screen.getByRole('button', { name: /Release leader/ })).toBeInTheDocument()
        expect(screen.queryByTestId('session-group-summary')).not.toBeInTheDocument()
        view.unmount()

        renderList([leader, memberA, archived(memberB)])
        expect(screen.getByRole('button', { name: /1 member\b/ })).toBeInTheDocument()
    })
})

function openLeaderMenu() {
    const row = screen.getByRole('button', { name: /Release leader/ })
    fireEvent.mouseDown(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.mouseUp(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 })
}

describe('SessionList dissolve group', () => {
    const openDissolve = () => {
        openLeaderMenu()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Dissolve group' }))
    }

    function renderWithApi(
        sessions: SessionSummary[],
        archiveSession: (id: string) => Promise<void>,
        // What the hub lists when the leader's turn comes. By default, the
        // sessions whose archive succeeded read as archived.
        getSessionsOverride?: () => Promise<{ sessions: SessionSummary[] }>
    ) {
        const done = new Set<string>()
        const requestArchive = archiveSession
        archiveSession = async (id) => {
            await requestArchive(id)
            done.add(id)
        }
        const getSessions = getSessionsOverride
            ?? (async () => ({ sessions: sessions.map(session => done.has(session.id) ? archived(session) : session) }))
        return render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={sessions}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={{ archiveSession, getSessions, getReadStateScope: () => 'test' } as never}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
    }

    it('warns about what it interrupts, then archives the members before the leader', async () => {
        const archived: string[] = []
        const sessions = groupSessions({ thinking: true })
        sessions[2] = {
            ...sessions[2]!,
            metadata: { ...sessions[2]!.metadata!, worktree: { basePath: '/work/other', branch: 'docs', name: 'docs' } },
        }
        // An archived member has nothing left to stop.
        sessions.push(makeSession({
            id: 'member-done',
            metadata: { path: PROJECT_PATH, name: 'Done earlier', flavor: 'claude', groupLeaderId: 'leader', lifecycleState: 'archived' },
        }))
        renderWithApi(sessions, async (id) => { archived.push(id) })

        openDissolve()
        const dialog = within(screen.getByRole('dialog'))
        expect(dialog.getByText(/Archive the 3 running sessions of the group led by "Release leader"\?/)).toBeInTheDocument()
        expect(dialog.getByText(/1 still working\./)).toBeInTheDocument()
        expect(dialog.getByText(/1 in a worktree/)).toBeInTheDocument()

        fireEvent.click(dialog.getByRole('button', { name: 'Archive' }))
        await vi.waitFor(() => expect(archived).toHaveLength(3))
        expect(archived.slice(0, 2).sort()).toEqual(['member-a', 'member-b'])
        expect(archived[2]).toBe('leader')
    })

    it('keeps the leader running when a member cannot be archived', async () => {
        const attempted: string[] = []
        renderWithApi(groupSessions(), async (id) => {
            attempted.push(id)
            if (id === 'member-a') throw new Error('runner reports the session is still alive')
        })

        openDissolve()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))

        // The dialog closes once the whole run, leader step included, has settled.
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    it('retries a member whose archive failed even after it shows as archived', async () => {
        const attempted: string[] = []
        let failMember = true
        const sessions = groupSessions()
        const view = renderWithApi(sessions, async (id) => {
            attempted.push(id)
            if (id === 'member-a' && failMember) throw new Error('cleanup not confirmed')
        })
        const dissolve = async () => {
            openDissolve()
            fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
            await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        }
        await dissolve()
        expect(attempted).not.toContain('leader')

        // Both members now read as archived; member-a's cleanup was never confirmed.
        const archivedMember = (session: SessionSummary): SessionSummary => ({
            ...session, active: false, metadata: { ...session.metadata!, lifecycleState: 'archived' },
        })
        const next = [sessions[0]!, archivedMember(sessions[1]!), archivedMember(sessions[2]!)]
        view.rerender(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={next}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={{
                                archiveSession: async (id: string) => { attempted.push(id) },
                                getSessions: async () => ({ sessions: next }),
                                getReadStateScope: () => 'test',
                            } as never}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        failMember = false
        attempted.length = 0
        await dissolve()

        expect(attempted).toEqual(['member-a', 'leader'])
    })

    it('keeps the leader running when a member joined during the dissolve', async () => {
        const attempted: string[] = []
        const sessions = groupSessions()
        const joined = makeSession({
            id: 'member-late',
            active: true,
            metadata: { path: PROJECT_PATH, name: 'Spawned late', flavor: 'claude', groupLeaderId: 'leader' },
        })
        renderWithApi(sessions, async (id) => { attempted.push(id) }, async () => ({ sessions: [...sessions, joined] }))

        openDissolve()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    const archived = (session: SessionSummary): SessionSummary => ({
        ...session, active: false, metadata: { ...session.metadata!, lifecycleState: 'archived' },
    })
    const confirmDissolve = async () => {
        openDissolve()
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Archive' }))
        await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    }

    it('keeps the leader running when an archived member was reopened meanwhile', async () => {
        const attempted: string[] = []
        const sessions = groupSessions()
        // Reopen reuses the session id, so the hub lists member-a as live again.
        renderWithApi(sessions, async (id) => { attempted.push(id) }, async () => ({
            sessions: [sessions[0]!, sessions[1]!, archived(sessions[2]!)],
        }))

        await confirmDissolve()

        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    it('still retries an unconfirmed member when browser storage cannot be written', async () => {
        const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('quota', 'QuotaExceededError')
        })
        const [leader, memberA, memberB] = groupSessions()
        const view = renderWithApi([leader!, memberA!, memberB!], async (id) => {
            if (id === 'member-a') throw new Error('cleanup not confirmed')
        })
        try {
            await confirmDissolve()
        } finally {
            setItem.mockRestore()
        }

        view.unmount()
        const attempted: string[] = []
        renderWithApi([leader!, archived(memberA!), archived(memberB!)], async (id) => { attempted.push(id) })
        await confirmDissolve()

        expect(attempted).toEqual(['member-a', 'leader'])
    })

    it('keeps the leader running while a newly spawned member is still starting', async () => {
        const attempted: string[] = []
        const sessions = groupSessions()
        // The hub creates the row before the member's agent connects.
        const starting = makeSession({
            id: 'member-starting',
            createdAt: Date.now(),
            metadata: { path: PROJECT_PATH, flavor: 'claude', groupLeaderId: 'leader' },
        })
        renderWithApi(sessions, async (id) => { attempted.push(id) }, async () => ({ sessions: [...sessions, starting] }))

        await confirmDissolve()

        expect(attempted.sort()).toEqual(['member-a', 'member-b'])
    })

    it('retries an unconfirmed member archive after a reload', async () => {
        localStorage.setItem('hapi.dissolve-unconfirmed.v1:test', JSON.stringify({ leader: ['member-a'] }))
        const attempted: string[] = []
        const [leader, memberA, memberB] = groupSessions()
        renderWithApi([leader!, archived(memberA!), archived(memberB!)], async (id) => { attempted.push(id) })

        await confirmDissolve()

        expect(attempted).toEqual(['member-a', 'leader'])
        expect(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')).toBe('{}')
    })

    it('keeps a retry for a leader whose archive was not confirmed', async () => {
        const sessions = groupSessions()
        const view = renderWithApi(sessions, async (id) => {
            if (id === 'leader') throw new Error('cleanup not confirmed')
        })
        await confirmDissolve()
        expect(JSON.parse(localStorage.getItem('hapi.dissolve-unconfirmed.v1:test')!)).toEqual({ leader: ['leader'] })

        // The whole group now reads as archived, yet the leader is still owed a retry.
        view.unmount()
        const attempted: string[] = []
        renderWithApi(sessions.map(archived), async (id) => { attempted.push(id) })
        // A folder of archived sessions starts folded.
        fireEvent.click(screen.getByTitle(PROJECT_PATH))
        await confirmDissolve()

        expect(attempted).toEqual(['leader'])
        openLeaderMenu()
        expect(screen.getByRole('menu')).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Dissolve group' })).not.toBeInTheDocument()
    })

    it('stays available when no member is nested under the leader', () => {
        const sessions = groupSessions()
        sessions[1] = { ...sessions[1]!, globalPinned: true }
        sessions[2] = { ...sessions[2]!, globalPinned: true }
        renderWithApi(sessions, async () => {})

        // No toggle: nothing is nested, but the leader still says it leads a group.
        expect(screen.queryByRole('button', { name: /\d+ members?\b/ })).not.toBeInTheDocument()
        expect(screen.getByTestId('session-group-summary')).toHaveTextContent('2 members')
        openDissolve()
        expect(within(screen.getByRole('dialog')).getByText(/Archive the 3 running sessions/)).toBeInTheDocument()
    })

    it('offers no dissolve on a running leader whose members are all archived', () => {
        const [leader, ...members] = groupSessions()
        renderWithApi([leader!, ...members.map(archived)], async () => {})

        openLeaderMenu()
        expect(screen.getByRole('menu')).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Dissolve group' })).not.toBeInTheDocument()
    })

    it('keeps dissolve on a running leader while its only remaining member is starting', () => {
        const [leader, ...members] = groupSessions()
        const starting = makeSession({
            id: 'member-starting',
            createdAt: Date.now(),
            metadata: { path: PROJECT_PATH, flavor: 'claude', groupLeaderId: 'leader' },
        })
        renderWithApi([leader!, ...members.map(archived), starting], async () => {})

        openLeaderMenu()
        expect(screen.getByRole('menuitem', { name: 'Dissolve group' })).toBeInTheDocument()
    })

    it('keeps dissolve on a running leader that is owed an archive retry', () => {
        localStorage.setItem('hapi.dissolve-unconfirmed.v1:test', JSON.stringify({ leader: ['leader'] }))
        const [leader, ...members] = groupSessions()
        renderWithApi([leader!, ...members.map(archived)], async () => {})

        openLeaderMenu()
        expect(screen.getByRole('menuitem', { name: 'Dissolve group' })).toBeInTheDocument()
    })

    it('offers nothing to dissolve once the whole group is archived', () => {
        const archivedGroup = groupSessions().map(session => ({
            ...session,
            active: false,
            metadata: { ...session.metadata!, lifecycleState: 'archived' },
        }))
        renderWithApi(archivedGroup, async () => {})
        // A folder of archived sessions starts folded.
        fireEvent.click(screen.getByTitle(PROJECT_PATH))

        openLeaderMenu()
        expect(screen.getByRole('menu')).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Dissolve group' })).not.toBeInTheDocument()
    })
})

describe('SessionList session drag', () => {
    it('lets a session with a conversation be dragged as a mention', () => {
        renderList([
            makeSession({ id: 'chat', hasConversationContent: true, metadata: { path: PROJECT_PATH, name: 'Fix login' } }),
            makeSession({ id: 'empty', active: true, metadata: { path: PROJECT_PATH, name: 'Empty stub' } }),
        ])
        expect(screen.getByRole('button', { name: /Empty stub/ })).toHaveAttribute('draggable', 'false')

        const row = screen.getByRole('button', { name: /Fix login/ })
        expect(row).toHaveAttribute('draggable', 'true')
        const setData = vi.fn()
        fireEvent.dragStart(row, { dataTransfer: { setData } })
        expect(setData).toHaveBeenCalledWith(
            'application/x-hapi-session-mention',
            JSON.stringify({ id: 'chat', title: 'Fix login' })
        )
    })
})


function openRowMenu(name: RegExp) {
    const row = screen.getByRole('button', { name })
    fireEvent.mouseDown(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.mouseUp(row, { button: 2, clientX: 10, clientY: 10 })
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 })
}

function ToastList() {
    const { toasts } = useToast()
    return <>{toasts.map(toast => <div key={toast.id} role="alert">{toast.title}: {toast.body}</div>)}</>
}

function renderGroupActions(
    sessions: SessionSummary[],
    overrides: {
        changeSessionGroup?: (id: string, request: unknown) => Promise<unknown>
        getSessions?: () => Promise<{ sessions: SessionSummary[] }>
    } = {}
) {
    const changeSessionGroup = vi.fn(overrides.changeSessionGroup ?? (async () => ({ ok: true })))
    const archiveSession = vi.fn(async () => {})
    const getSessions = vi.fn(overrides.getSessions ?? (async () => ({ sessions })))
    const getMachines = vi.fn(async () => ({ machines: [] }))
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const invalidateQueries = vi.spyOn(client, 'invalidateQueries')
    const list = (sessions: SessionSummary[]) => (
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader={false}
                        api={{
                            archiveSession,
                            changeSessionGroup,
                            getSessions,
                            getMachines,
                            getReadStateScope: () => 'test',
                        } as never}
                    />
                    <ToastList />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    const view = render(list(sessions))
    return { ...view, changeSessionGroup, getSessions, invalidateQueries, setSessions: (next: SessionSummary[]) => view.rerender(list(next)) }
}

describe('SessionList group actions', () => {
    it('offers Move and Leave on a member row and sends the chosen request', async () => {
        const sessions = [
            ...groupSessions(),
            makeSession({
                id: 'other',
                active: false,
                updatedAt: 50,
                metadata: { path: PROJECT_PATH, name: 'Other work', flavor: 'claude' },
            }),
        ]
        const { changeSessionGroup, invalidateQueries } = renderGroupActions(sessions)
        fireEvent.click(screen.getByRole('button', { name: /\d+ members?\b/ }))

        openRowMenu(/Fix login/)
        expect(screen.getByRole('menuitem', { name: 'Move to group…' })).toBeInTheDocument()
        expect(screen.getByRole('menuitem', { name: 'Leave group' })).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Ungroup' })).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('menuitem', { name: 'Leave group' }))
        await waitFor(() => expect(changeSessionGroup).toHaveBeenCalledWith('member-a', { action: 'leave' }))
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })

        changeSessionGroup.mockClear()
        invalidateQueries.mockClear()
        openRowMenu(/Fix login/)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Move to group…' }))

        const dialog = await screen.findByRole('dialog')
        const target = await within(dialog).findByRole('button', { name: /Other work/ })
        fireEvent.click(target)
        await waitFor(() => expect(changeSessionGroup).toHaveBeenCalledWith('member-a', {
            action: 'join',
            leaderId: 'other',
        }))
        await waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.sessions }))
    })

    it('offers Ungroup and not Move on a leader whose members are all archived', () => {
        const archived = (session: SessionSummary): SessionSummary => ({
            ...session, active: false, metadata: { ...session.metadata!, lifecycleState: 'archived' },
        })
        const [leader, ...members] = groupSessions()
        renderGroupActions([leader!, ...members.map(archived)])
        fireEvent.click(screen.getByTitle(PROJECT_PATH))

        openLeaderMenu()
        expect(screen.getByRole('menuitem', { name: 'Ungroup' })).toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Move to group…' })).not.toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Leave group' })).not.toBeInTheDocument()
    })

    it('hides the group actions while a dissolve retry is owed', () => {
        localStorage.setItem('hapi.dissolve-unconfirmed.v1:test', JSON.stringify({ leader: ['member-a'] }))
        renderGroupActions(groupSessions())
        fireEvent.click(screen.getByRole('button', { name: /\d+ members?\b/ }))

        openRowMenu(/Fix login/)
        expect(screen.queryByRole('menuitem', { name: 'Move to group…' })).not.toBeInTheDocument()
        expect(screen.queryByRole('menuitem', { name: 'Leave group' })).not.toBeInTheDocument()

        openLeaderMenu()
        expect(screen.queryByRole('menuitem', { name: 'Ungroup' })).not.toBeInTheDocument()

        cleanup()
        localStorage.setItem('hapi.dissolve-unconfirmed.v1:test', JSON.stringify({ solo: ['solo'] }))
        renderGroupActions([
            makeSession({ id: 'solo', active: true, metadata: { path: PROJECT_PATH, name: 'Solo work', flavor: 'claude' } }),
        ])
        openRowMenu(/Solo work/)
        expect(screen.queryByRole('menuitem', { name: 'Move to group…' })).not.toBeInTheDocument()
    })

    it.each(['Ungroup', 'Dissolve group'])('%s does not open again by itself after another client emptied the group', (action) => {
        const [leader, member, other] = groupSessions()
        const { setSessions } = renderGroupActions([leader!, member!, other!])
        openLeaderMenu()
        fireEvent.click(screen.getByRole('menuitem', { name: action }))
        expect(screen.getByRole('dialog')).toBeInTheDocument()

        const released = [member!, other!].map(session => ({
            ...session, metadata: { ...session.metadata!, groupLeaderId: undefined },
        }))
        setSessions([leader!, ...released])
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

        setSessions([leader!, member!, released[1]!])
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('reports a refused Leave and Ungroup', async () => {
        renderGroupActions(groupSessions(), { changeSessionGroup: async () => { throw new Error('refused') } })
        fireEvent.click(screen.getByRole('button', { name: /\d+ members?\b/ }))
        openRowMenu(/Fix login/)
        fireEvent.click(screen.getByRole('menuitem', { name: 'Leave group' }))
        await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1))
        expect(screen.getByRole('alert')).toHaveTextContent('refused')

        openLeaderMenu()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Ungroup' }))
        fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Ungroup' }))
        await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2))
    })

    it('confirms Ungroup with both counts, sends nothing when cancelled, then sends ungroup on confirm', async () => {
        const sessions = groupSessions()
        sessions[2] = {
            ...sessions[2]!,
            active: false,
            metadata: { ...sessions[2]!.metadata!, lifecycleState: 'archived' },
        }
        const { changeSessionGroup, invalidateQueries } = renderGroupActions(sessions)

        openLeaderMenu()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Ungroup' }))
        let dialog = within(screen.getByRole('dialog'))
        expect(dialog.getByText(/Release 2 sessions/)).toBeInTheDocument()
        expect(dialog.getByText(/1 of them are archived/)).toBeInTheDocument()
        expect(dialog.getByText(/Nothing is stopped/)).toBeInTheDocument()
        expect(dialog.getByText(/cannot be undone/)).toBeInTheDocument()
        expect(dialog.getByRole('button', { name: 'Ungroup' }).className).not.toContain('bg-red-600')

        fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(changeSessionGroup).not.toHaveBeenCalled()

        openLeaderMenu()
        fireEvent.click(screen.getByRole('menuitem', { name: 'Ungroup' }))
        dialog = within(screen.getByRole('dialog'))
        fireEvent.click(dialog.getByRole('button', { name: 'Ungroup' }))
        await waitFor(() => expect(changeSessionGroup).toHaveBeenCalledWith('leader', { action: 'ungroup' }))
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })
})
