import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState, type ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import type { Machine, SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList, SessionListSearch } from './SessionList'

const SEARCH_LABEL = 'Search sessions (title, path, Agent, machine name, ID, and more)'
const SEARCH_PLACEHOLDER = 'Search title/path/Agent/machine/ID…'
const SEARCH_SCOPE_LABEL = 'Search scope'

afterEach(() => cleanup())
beforeEach(() => window.localStorage.clear())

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
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        ...overrides
    }
}

function renderWithProviders(children: ReactNode) {
    const queryClient = new QueryClient({
        defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
        }
    })

    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    {children}
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function makeMachine(overrides: Partial<Machine> & { id: string }): Machine {
    return {
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: null,
        metadataVersion: 0,
        runnerState: null,
        runnerStateVersion: 0,
        health: null,
        ...overrides
    }
}

function renderSessionList(
    sessions: SessionSummary[],
    apiOrMachinesById?: ApiClient | null | Record<string, Machine>,
    onRefresh: () => Promise<unknown> | void = vi.fn(),
    machinesByIdParam?: Record<string, Machine>
) {
    const isApiClient = Boolean(
        apiOrMachinesById &&
        ('getScratchlistSessionIds' in apiOrMachinesById || typeof (apiOrMachinesById as any).fetch === 'function')
    )
    const api = isApiClient ? (apiOrMachinesById as ApiClient) : null
    const machinesById = isApiClient
        ? machinesByIdParam
        : (apiOrMachinesById && !('getScratchlistSessionIds' in apiOrMachinesById)
            ? (apiOrMachinesById as Record<string, Machine>)
            : undefined)
    return renderWithProviders(
        <SessionList
            sessions={sessions}
            selectedSessionId={null}
            onSelect={vi.fn()}
            onNewSession={vi.fn()}
            onRefresh={onRefresh}
            isLoading={false}
            renderHeader={false}
            api={api}
            machineLabelsById={{ 'machine-1': 'Mint', 'machine-2': 'Teemo' }}
            machinesById={machinesById}
        />
    )
}

const multiMachineSessions = [
    makeSession({
        id: 'session-m1',
        updatedAt: 100,
        metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
    }),
    makeSession({
        id: 'session-m2',
        updatedAt: 90,
        metadata: { path: '/work/docs', machineId: 'machine-2', agentSessionId: 'thread-2' }
    })
]

describe('SessionList machine filter', () => {
    beforeEach(() => {
        window.localStorage.clear()
    })

    it('shows a compact summary row instead of filter chips on a single machine', () => {
        renderSessionList([
            makeSession({
                id: 'session-1',
                updatedAt: 100,
                metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
            })
        ])

        // One machine has nothing to filter — no bar, no mobile filter menu.
        expect(screen.queryByRole('group', { name: 'Filter sessions by machine' })).toBeNull()
        expect(screen.queryByRole('button', { name: 'Filter sessions by machine' })).toBeNull()
        // The machine label and session count stay visible.
        const summary = screen.getByText('Mint').parentElement!
        expect(within(summary).getByText('(1)')).toBeTruthy()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it('shows machine health inline on the single-machine summary row', () => {
        renderSessionList(
            [
                makeSession({
                    id: 'session-1',
                    updatedAt: 100,
                    metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
                })
            ],
            {
                'machine-1': makeMachine({
                    id: 'machine-1',
                    health: { collectedAt: 100, cpuPercent: 12, memoryPercent: 88 }
                })
            }
        )

        expect(screen.getByText('CPU 12% · RAM 88%')).toBeTruthy()
    })

    it('shows the summary row for a sole machine with no visible sessions', () => {
        // Fresh install / "active only" filtering: zero session groups, but the
        // sole machine is online and its health must stay visible.
        renderSessionList(
            [],
            {
                'machine-1': makeMachine({
                    id: 'machine-1',
                    health: { collectedAt: 100, cpuPercent: 12, memoryPercent: 88 }
                })
            }
        )

        const summary = screen.getByText('Mint').parentElement!
        expect(within(summary).getByText('(0)')).toBeTruthy()
        expect(screen.getByText('CPU 12% · RAM 88%')).toBeTruthy()
    })

    it('shows the filter bar and machine-suffixed group titles with multiple machines', () => {
        renderSessionList(multiMachineSessions)

        expect(screen.getByRole('group', { name: 'Filter sessions by machine' })).toBeTruthy()
        // Mobile (below md) counterpart: the session and machine filters share
        // one compact filter icon and menu.
        const filterButtons = screen.getAllByRole('button', { name: 'Sort and filter' })
        expect(filterButtons).toHaveLength(1)
        expect(screen.getByRole('button', { name: /All \(2\)/ })).toBeTruthy()
        const hapiHeader = screen.getByTitle('/work/hapi')
        expect(within(hapiHeader).getByText('hapi')).toBeTruthy()
        expect(within(hapiHeader).getByText('Mint')).toBeTruthy()
        const docsHeader = screen.getByTitle('/work/docs')
        expect(within(docsHeader).getByText('docs')).toBeTruthy()
        expect(within(docsHeader).getByText('Teemo')).toBeTruthy()
    })

    it('disambiguates colliding basenames on the same machine while keeping cross-machine basenames compact', () => {
        renderSessionList([
            makeSession({
                id: 'session-work-hapi',
                updatedAt: 100,
                metadata: { path: '/Users/dev/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1' }
            }),
            makeSession({
                id: 'session-oss-hapi',
                updatedAt: 95,
                metadata: { path: '/Users/dev/oss/hapi', machineId: 'machine-1', agentSessionId: 'thread-2' }
            }),
            makeSession({
                id: 'session-teemo-hapi',
                updatedAt: 90,
                metadata: { path: '/Users/dev/work/hapi', machineId: 'machine-2', agentSessionId: 'thread-3' }
            })
        ])

        const workHeader = screen.getAllByTitle('/Users/dev/work/hapi')
        expect(workHeader).toHaveLength(2)
        expect(within(workHeader[0]).getByText('work/hapi')).toBeTruthy()
        expect(within(workHeader[0]).getByText('Mint')).toBeTruthy()
        const ossHeader = screen.getByTitle('/Users/dev/oss/hapi')
        expect(within(ossHeader).getByText('oss/hapi')).toBeTruthy()
        expect(within(ossHeader).getByText('Mint')).toBeTruthy()
        expect(within(workHeader[1]).getByText('hapi')).toBeTruthy()
        expect(within(workHeader[1]).getByText('Teemo')).toBeTruthy()
    })

    it('filters directory groups when a machine chip is selected', () => {
        renderSessionList(multiMachineSessions)

        fireEvent.click(screen.getByRole('button', { name: /^Teemo \(1\)/ }))

        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        const docsHeader = screen.getByTitle('/work/docs')
        expect(within(docsHeader).getByText('docs')).toBeTruthy()
        // Machine suffix disappears once a single machine is selected
        expect(within(docsHeader).queryByText('Teemo')).toBeNull()
        expect(window.localStorage.getItem('hapi-session-list-machine-filter')).toBe('machine-2')
    })

    it('uses the persisted unread view as the unified filter state through patches and reset', () => {
        window.localStorage.setItem('hapi-session-list-unread-only', 'true')
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderSessionList([
            makeSession({ id: 'unread-only', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/unread', name: 'Unread row' } }),
            makeSession({ id: 'read-only', updatedAt: 500, contentRevision: 1, readState: readState(1), metadata: { path: '/work/read', name: 'Read row' } })
        ])

        expect(screen.queryByTitle('/work/read')).toBeNull()
        const viewButton = screen.getAllByTestId('session-list-view-button').find(button => !button.closest('[inert]'))!
        fireEvent.click(viewButton)
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Date created' }))

        expect(screen.getByRole('menuitemcheckbox', { name: 'Unread only' })).toHaveAttribute('aria-checked', 'true')
        expect(screen.queryByTitle('/work/read')).toBeNull()

        fireEvent.click(screen.getByRole('menuitem', { name: 'Reset to default' }))
        expect(screen.getByRole('menuitemcheckbox', { name: 'Unread only' })).toHaveAttribute('aria-checked', 'false')
        expect(screen.getByTitle('/work/read')).toBeTruthy()
    })

    it('preserves a selected machine when unread filtering has no matches for it', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderSessionList([
            makeSession({
                id: 'unread-m1',
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(0),
                metadata: { path: '/work/m1-unread', machineId: 'machine-1', name: 'Unread on Mint' }
            }),
            makeSession({
                id: 'read-m2',
                updatedAt: 500,
                contentRevision: 1,
                readState: readState(1),
                metadata: { path: '/work/m2-read', machineId: 'machine-2', name: 'Read on Teemo' }
            })
        ])

        const teemo = screen.getByRole('button', { name: /^Teemo \(1\)$/ })
        fireEvent.click(teemo)
        expect(teemo).toHaveAttribute('aria-pressed', 'true')

        fireEvent.click(screen.getAllByRole('button', { name: 'Sort and filter' })[0])
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))

        expect(screen.getByRole('button', { name: /^Teemo \(1\)$/ })).toHaveAttribute('aria-pressed', 'true')
        expect(screen.queryByTitle('/work/m1-unread')).toBeNull()
        expect(screen.queryByTitle('/work/m2-read')).toBeNull()
        expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
    })

    it('falls back to All when the persisted machine no longer has sessions', () => {
        window.localStorage.setItem('hapi-session-list-machine-filter', 'gone-machine')
        renderSessionList(multiMachineSessions)

        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
        expect(screen.getByTitle('/work/docs')).toBeTruthy()
        expect(screen.getByRole('button', { name: /All \(2\)/ }).getAttribute('aria-pressed')).toBe('true')
    })

    it('shows an empty state when the search only matches sessions on another machine', () => {
        renderSessionList([
            makeSession({
                id: 'session-alpha',
                updatedAt: 100,
                metadata: { path: '/work/hapi', machineId: 'machine-1', agentSessionId: 'thread-1', name: 'Alpha task' }
            }),
            makeSession({
                id: 'session-beta',
                updatedAt: 90,
                metadata: { path: '/work/docs', machineId: 'machine-2', agentSessionId: 'thread-2', name: 'Beta task' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'alpha' } })
        fireEvent.click(screen.getByRole('button', { name: /^Teemo \(1\)/ }))

        expect(screen.getByText('No sessions match your filters.')).toBeTruthy()
        expect(screen.queryByTitle('/work/hapi')).toBeNull()
        expect(screen.queryByTitle('/work/docs')).toBeNull()
    })

    it('excludes the desktop session filter from the mobile toolbar budget', () => {
        vi.stubGlobal('matchMedia', vi.fn(() => ({
            matches: false,
            media: '(min-width: 768px)',
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn()
        })))
        try {
            renderSessionList(multiMachineSessions, {
                'machine-1': makeMachine({ id: 'machine-1' }),
                'machine-2': makeMachine({ id: 'machine-2' })
            })

            fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
            const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
            fireEvent.change(input, { target: { value: 'a very long collapsed session search query' } })
            fireEvent.blur(input)

            const actions = screen.getByTestId('session-list-header-actions')
            expect(screen.getAllByRole('button', { name: 'Sort and filter' })).toHaveLength(1)
            expect(document.querySelector('[data-measure-id="session-filter"]')).toBeNull()
        } finally {
            vi.unstubAllGlobals()
        }
    })

    it('combines session and machine options in the mobile filter menu', () => {
        renderSessionList(multiMachineSessions)

        const mobileTrigger = screen.getAllByRole('button', { name: 'Sort and filter' })
            .find((button) => !button.closest('[inert]'))
        expect(mobileTrigger).toBeTruthy()
        fireEvent.click(mobileTrigger!)

        const menu = screen.getByRole('menu', { name: 'Sort and filter' })
        expect(within(menu).getByRole('group', { name: 'Show' })).toBeTruthy()
        expect(within(menu).getByRole('group', { name: 'Filter sessions by machine' })).toBeTruthy()
        expect(Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="menuitemcheckbox"], [role="menuitem"]')).map((item) => item.textContent?.replace(/\s+/g, ''))).toEqual([
            'Lastmessage',
            'Datecreated',
            'Activefirst',
            'Allsessions',
            'Activeonly',
            'Archivedonly',
            'Unreadonly',
            'Updateddate',
            'Activenow',
            'Workingonly',
            'Withdraftsonly',
            'Blockedonly',
            'All(2)',
            'Mint(1)',
            'Teemo(1)'
        ])
        expect(within(menu).getByRole('menuitemradio', { name: /All \(2\)/ })).toBeTruthy()
        expect(within(menu).getByRole('menuitemradio', { name: /Mint \(1\)/ })).toBeTruthy()
        expect(within(menu).getByRole('menuitemradio', { name: /^Teemo \(1\)$/ })).toBeTruthy()
    })
})

describe('SessionList session filter menu', () => {
    it('lists unread, date, active, working, scratchlist, and blocked and closes when clicking outside', () => {
        renderSessionList([
            makeSession({ id: 'session-1', metadata: { path: '/work/hapi', name: 'Session one' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))

        const menu = screen.getByRole('menu', { name: 'Sort and filter' })
        expect(Array.from(menu.querySelectorAll('[role="menuitemradio"], [role="menuitemcheckbox"], [role="menuitem"]')).map((item) => item.textContent)).toEqual([
            'Last message',
            'Date created',
            'Active first',
            'All sessions',
            'Active only',
            'Archived only',
            'Unread only',
            'Updated date',
            'Active now',
            'Working only',
            'With drafts only',
            'Blocked only'
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
        expect(screen.queryByRole('menu', { name: 'Sort and filter' })).toBeNull()
    })

    it('opens the existing date picker from the unified filter menu with high stacking context and navigates months', () => {
        renderSessionList([
            makeSession({ id: 'session-1', metadata: { path: '/work/hapi', name: 'Session one' } })
        ])

        expect(screen.queryByRole('button', { name: 'Filter sessions by update date' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))

        const menu = screen.getByRole('menu', { name: 'Sort and filter' })
        fireEvent.click(within(menu).getByRole('menuitem', { name: 'Updated date' }))

        expect(screen.getByRole('menu', { name: 'Sort and filter' })).toBeTruthy()
        const dialog = screen.getByRole('dialog', { name: 'Filter sessions by update date' })
        expect(dialog).toBeTruthy()
        expect(dialog.className).toContain('z-[60]')

        const prevMonthButton = within(dialog).getByRole('button', { name: 'Previous month' })
        const nextMonthButton = within(dialog).getByRole('button', { name: 'Next month' })
        expect(prevMonthButton).toBeTruthy()
        expect(nextMonthButton).toBeTruthy()
        fireEvent.click(prevMonthButton)
        fireEvent.click(nextMonthButton)

        const dayButtons = within(dialog).getAllByRole('button').filter(b => /^\d+$/.test(b.textContent?.trim() || ''))
        expect(dayButtons.length).toBeGreaterThan(0)
        fireEvent.click(dayButtons[0])
        fireEvent.click(dayButtons[Math.min(5, dayButtons.length - 1)])
        expect(screen.queryByRole('dialog', { name: 'Filter sessions by update date' })).toBeNull()
    })

    it('filters by scratchlist session ids using one batch request', async () => {
        const getScratchlistSessionIds = vi.fn().mockResolvedValue(['session-with-draft'])
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'session-with-draft', metadata: { path: '/work/draft', name: 'Draft session' } }),
            makeSession({ id: 'session-without-draft', metadata: { path: '/work/empty', name: 'Empty session' } })
        ], api)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))

        await waitFor(() => expect(getScratchlistSessionIds).toHaveBeenCalledTimes(1))
        await waitFor(() => {
            expect(screen.getByTitle('/work/draft')).toBeTruthy()
            expect(screen.queryByTitle('/work/empty')).toBeNull()
        })
    })

    it('retries scratchlist status after a request failure', async () => {
        const getScratchlistSessionIds = vi.fn()
            .mockRejectedValueOnce(new Error('temporary failure'))
            .mockResolvedValueOnce(['session-with-draft'])
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'session-with-draft', metadata: { path: '/work/draft', name: 'Draft session' } }),
            makeSession({ id: 'session-without-draft', metadata: { path: '/work/empty', name: 'Empty session' } })
        ], api)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))

        await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

        await waitFor(() => {
            expect(getScratchlistSessionIds).toHaveBeenCalledTimes(2)
            expect(screen.getByTitle('/work/draft')).toBeTruthy()
            expect(screen.queryByTitle('/work/empty')).toBeNull()
        })
    })

    it('refreshes scratchlist status with pull-to-refresh', async () => {
        const getScratchlistSessionIds = vi.fn().mockResolvedValue(['session-with-draft'])
        const onRefresh = vi.fn().mockResolvedValue(undefined)
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'session-with-draft', metadata: { path: '/work/draft', name: 'Draft session' } })
        ], api, onRefresh)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))
        await waitFor(() => expect(getScratchlistSessionIds).toHaveBeenCalledTimes(1))

        const scrollContainer = document.querySelector('.session-list-scrollbar-left') as HTMLElement
        fireEvent.touchStart(scrollContainer, { touches: [{ clientY: 100 }] })
        fireEvent.touchMove(scrollContainer, { touches: [{ clientY: 180 }] })
        fireEvent.touchEnd(scrollContainer)

        await waitFor(() => {
            expect(onRefresh).toHaveBeenCalledTimes(1)
            expect(getScratchlistSessionIds).toHaveBeenCalledTimes(2)
        })
    })

    it('allows unread and scratchlist filters to be selected together', async () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        const getScratchlistSessionIds = vi.fn().mockResolvedValue(['draft-unread', 'draft-seen'])
        const api = { getScratchlistSessionIds } as unknown as ApiClient
        renderSessionList([
            makeSession({ id: 'draft-unread', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/draft-unread', name: 'Draft unread' } }),
            makeSession({ id: 'draft-seen', updatedAt: 500, contentRevision: 1, readState: readState(1), metadata: { path: '/work/draft-seen', name: 'Draft seen' } }),
            makeSession({ id: 'plain-unread', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/plain-unread', name: 'Plain unread' } })
        ], api)

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))
        expect(screen.getByRole('menu', { name: 'Sort and filter' })).toBeTruthy()
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'With drafts only' }))

        await waitFor(() => expect(getScratchlistSessionIds).toHaveBeenCalledTimes(1))
        await waitFor(() => {
            expect(screen.getByTitle('/work/draft-unread')).toBeTruthy()
            expect(screen.queryByTitle('/work/draft-seen')).toBeNull()
            expect(screen.queryByTitle('/work/plain-unread')).toBeNull()
        })
    })

    it('filters to connected sessions with Active now, independent of the persisted Active status radio (#2002)', () => {
        renderSessionList([
            makeSession({ id: 'connected', active: true, metadata: { path: '/work/connected', name: 'Connected session' } }),
            makeSession({ id: 'disconnected', active: false, metadata: { path: '/work/disconnected', name: 'Disconnected session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Active now' }))

        expect(screen.getByTitle('/work/connected')).toBeTruthy()
        expect(screen.queryByTitle('/work/disconnected')).toBeNull()

        // Ephemeral: toggling it does not flip the persisted status radio.
        expect(screen.getByRole('menuitemradio', { name: 'All sessions' })).toHaveAttribute('aria-checked', 'true')
        expect(screen.getByRole('menuitemradio', { name: 'Active only' })).toHaveAttribute('aria-checked', 'false')
    })

    it('filters to connected thinking or background-task sessions with Working only (#2002)', () => {
        renderSessionList([
            makeSession({ id: 'working-thinking', active: true, thinking: true, metadata: { path: '/work/thinking', name: 'Thinking session' } }),
            makeSession({ id: 'working-job', active: true, backgroundTaskCount: 1, metadata: { path: '/work/job', name: 'Background job session' } }),
            makeSession({ id: 'idle-session', active: true, metadata: { path: '/work/idle', name: 'Idle session' } }),
            makeSession({ id: 'disconnected-stale', active: false, thinking: true, metadata: { path: '/work/disconnected', name: 'Disconnected stale session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))

        expect(screen.getByTitle('/work/thinking')).toBeTruthy()
        expect(screen.getByTitle('/work/job')).toBeTruthy()
        expect(screen.queryByTitle('/work/idle')).toBeNull()
        expect(screen.queryByTitle('/work/disconnected')).toBeNull()
    })

    it('filters to blocked sessions with Blocked only, AND-composed with other lenses (#1996)', () => {
        renderSessionList([
            makeSession({
                id: 'blocked-one',
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/blocked', name: 'Blocked session' }
            }),
            makeSession({ id: 'fine-one', metadata: { path: '/work/fine', name: 'Fine session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))

        // Blocked sessions float into their own section (#1717), so they are
        // not found by directory-group title — assert by row id instead.
        expect(document.querySelector('[data-session-id="blocked-one"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="fine-one"]')).toBeNull()
    })

    it('AND-composes Blocked only with Working only (#1996)', () => {
        renderSessionList([
            makeSession({
                id: 'blocked-working',
                active: true,
                backgroundTaskCount: 1,
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/blocked-working', name: 'Blocked working session' }
            }),
            makeSession({
                id: 'blocked-idle',
                lastNotify: { status: 'blocked', at: Date.now(), note: 'needs a decision' },
                metadata: { path: '/work/blocked-idle', name: 'Blocked idle session' }
            }),
            makeSession({
                id: 'working-fine',
                active: true,
                thinking: true,
                metadata: { path: '/work/working-fine', name: 'Working fine session' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Blocked only' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))

        expect(document.querySelector('[data-session-id="blocked-working"]')).toBeTruthy()
        expect(document.querySelector('[data-session-id="blocked-idle"]')).toBeNull()
        expect(document.querySelector('[data-session-id="working-fine"]')).toBeNull()
    })

    it('keeps the existing unread filter behavior behind the unified menu', () => {
        const readState = (readRevision: number) => ({ readRevision, manualUnread: false, version: 0 })
        renderSessionList([
            makeSession({ id: 'session-unread', updatedAt: 500, contentRevision: 1, readState: readState(0), metadata: { path: '/work/unread', name: 'Unread session' } }),
            makeSession({ id: 'session-seen', updatedAt: 500, contentRevision: 1, readState: readState(1), metadata: { path: '/work/seen', name: 'Seen session' } })
        ])

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Unread only' }))

        expect(screen.getByTitle('/work/unread')).toBeTruthy()
        expect(screen.queryByTitle('/work/seen')).toBeNull()
    })
    it('uses the search scope dropdown to exclude matching sessions', () => {
        renderSessionList([
            makeSession({
                id: 'session-match',
                updatedAt: 100,
                metadata: { path: '/work/archive', machineId: 'machine-1', name: 'Archive task' }
            }),
            makeSession({
                id: 'session-keep',
                updatedAt: 90,
                metadata: { path: '/work/hapi', machineId: 'machine-1', name: 'Current task' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const scopeButton = screen.getByRole('button', { name: SEARCH_SCOPE_LABEL })
        expect(scopeButton).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(scopeButton)

        expect(screen.getByRole('button', { name: 'Default' })).toHaveAttribute('aria-pressed', 'true')
        fireEvent.click(screen.getByRole('button', { name: 'Exclude' }))
        expect(scopeButton).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByTitle('/work/archive')).toBeTruthy()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()

        fireEvent.change(screen.getByPlaceholderText(SEARCH_PLACEHOLDER), { target: { value: 'archive' } })

        expect(screen.queryByTitle('/work/archive')).toBeNull()
        expect(screen.getByTitle('/work/hapi')).toBeTruthy()
    })

    it('keeps the reusable search component inclusion-only without the mode callback', () => {
        renderWithProviders(
            <SessionListSearch
                value=""
                onChange={vi.fn()}
                expanded
                onExpandedChange={vi.fn()}
            />
        )

        expect(screen.queryByRole('button', { name: SEARCH_SCOPE_LABEL })).toBeNull()
    })

    it('returns focus to the input so an outside blur still collapses search', () => {
        renderSessionList([
            makeSession({
                id: 'session-focus',
                updatedAt: 100,
                metadata: { path: '/work/focus', machineId: 'machine-1', name: 'Focus test' }
            })
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByPlaceholderText(SEARCH_PLACEHOLDER)
        fireEvent.click(screen.getByRole('button', { name: SEARCH_SCOPE_LABEL }))
        fireEvent.click(screen.getByRole('button', { name: 'Exclude' }))

        expect(input).toHaveFocus()
        fireEvent.blur(input, { relatedTarget: document.body })

        expect(screen.queryByPlaceholderText(SEARCH_PLACEHOLDER)).toBeNull()
        expect(screen.getByRole('button', { name: SEARCH_LABEL })).toBeTruthy()
    })

})


describe('session search keyboard navigation', () => {
    it('floats the existing search field and opens the highlighted filtered session', () => {
        const onSelect = vi.fn()
        const onClose = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[
                    makeSession({ id: 'prod', updatedAt: 300, metadata: { path: '/work/vela', name: 'Production' } }),
                    makeSession({ id: 'dev', updatedAt: 200, metadata: { path: '/work/vela', name: 'Developer' } }),
                    makeSession({ id: 'other', updatedAt: 100, metadata: { path: '/work/other', name: 'Other' } }),
                ]}
                searchDialog={{ shortcut: 'mod+k', onClose, onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )

        const dialog = screen.getByRole('dialog', { name: 'Search sessions' })
        const input = within(dialog).getByRole('searchbox')
        expect(document.activeElement).toBe(input)
        fireEvent.change(input, { target: { value: 'vela' } })
        expect(within(dialog).queryByRole('button', { name: /^other\b/i })).toBeNull()

        const rows = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button.session-list-item'))
        expect(rows).toHaveLength(2)
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(rows[0].hasAttribute('data-search-highlighted')).toBe(true)
        expect(within(dialog).getByTestId('search-result-announcement')).toHaveTextContent(rows[0].dataset.searchResultLabel!)
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(rows[1].hasAttribute('data-search-highlighted')).toBe(true)
        expect(within(dialog).getByTestId('search-result-announcement')).toHaveTextContent(rows[1].dataset.searchResultLabel!)
        expect(input).toHaveFocus()
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyDown(input, { key: 'Enter', repeat: true })
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith(rows[1].closest('[data-session-row-id]')?.getAttribute('data-session-row-id'), undefined, undefined)
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it('dismisses a result menu before closing the search dialog on Escape', async () => {
        const session = makeSession({ id: 'menu', active: true, metadata: { path: '/work/a', name: 'Project menu' } })
        const onClose = vi.fn()
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[session]} searchDialog={{ shortcut: 'mod+k', onClose, onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'project' } })
        const row = dialog.getByRole('button', { name: /^Project menu\b/ })
        fireEvent.contextMenu(row)
        const menu = dialog.getByRole('menu')
        fireEvent.keyDown(menu, { key: 'Escape' })
        expect(dialog.queryByRole('menu')).toBeNull()
        expect(onClose).not.toHaveBeenCalled()
        expect(input).toHaveValue('project')
        await waitFor(() => expect(row).toHaveFocus())

        input.focus()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith('menu', undefined, undefined)

        const project = dialog.getByTitle('/work/a')
        project.focus()
        fireEvent.keyDown(project, { key: 'F10', shiftKey: true })
        fireEvent.keyDown(dialog.getByRole('menu'), { key: 'Escape' })
        expect(dialog.queryByRole('menu')).toBeNull()
        expect(onClose).not.toHaveBeenCalled()
        expect(input).toHaveValue('project')
        await waitFor(() => expect(project).toHaveFocus())
        fireEvent.keyDown(project, { key: 'Escape' })
        expect(onClose).toHaveBeenCalledOnce()
    })

    it('opens the focused message result for the selected session with a pending question', async () => {
        const session = makeSession({
            id: 'current', active: true, metadata: { path: '/work/project', name: 'Current session' },
            pendingRequestsCount: 1, pendingRequestKinds: ['input'],
            pendingRequests: [{ id: 'pending-question', kind: 'input', tool: 'AskUserQuestion', since: 1 }],
        })
        const api = {
            searchSessionContent: vi.fn().mockResolvedValue({
                results: [{ session, match: { messageId: 'matching-message', snippet: 'Release notes', truncated: false } }],
                hasPotentiallyIncompleteResults: false,
            }),
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        const onSelect = vi.fn()
        renderWithProviders(<SessionList
            sessions={[session]} selectedSessionId={session.id}
            searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
            onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={api}
        />)
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'release' } })
        const hit = await dialog.findByRole('button', { name: /Current session.*Release notes/ })
        fireEvent.contextMenu(hit)
        const menu = dialog.getByRole('menu')
        fireEvent.keyDown(menu, { key: 'Escape' })
        await waitFor(() => expect(hit).toHaveFocus())
        expect(fireEvent.keyDown(hit, { key: 'Enter' })).toBe(false)
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyUp(hit, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(session.id, 'matching-message', 'release')
    })

    it('keeps the highlighted message identity across refreshes and refuses to open a replacement', async () => {
        const sessions = ['first', 'second'].map(id => makeSession({
            id, active: true, metadata: { path: '/work/project', name: 'Same title' }
        }))
        const matches = sessions.map(session => ({
            session, match: { messageId: 'match-' + session.id, snippet: 'Same text', truncated: false }
        }))
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: matches, hasPotentiallyIncompleteResults: false,
        })
        const api = {
            searchSessionContent,
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        const onSelect = vi.fn()
        let refresh: () => void = () => {}
        function Search() {
            const [revision, setRevision] = useState(1)
            refresh = () => setRevision(previous => previous + 1)
            return <SessionList
                sessions={sessions.map(session => ({ ...session, contentRevision: revision }))}
                searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()}
                isLoading={false} api={api}
            />
        }
        renderWithProviders(<Search />)
        const input = screen.getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'text' } })
        await screen.findAllByRole('button', { name: /Same title.*Same text/ })
        const dialog = screen.getByRole('dialog')
        const status = within(dialog).getByTestId('search-result-announcement')
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(status).toHaveTextContent('1/2')
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(status).toHaveTextContent('2/2')
        const highlighted = dialog.querySelector<HTMLButtonElement>('[data-search-highlighted]')!
        const selectedId = highlighted.dataset.sessionId

        searchSessionContent.mockRejectedValueOnce(new Error('Temporary search failure'))
        act(refresh)
        await waitFor(() => expect(searchSessionContent).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(status).toBeEmptyDOMElement())
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()

        searchSessionContent.mockResolvedValue({
            results: [...matches].reverse(), hasPotentiallyIncompleteResults: false,
        })
        act(refresh)
        await waitFor(() => expect(searchSessionContent).toHaveBeenCalledTimes(3))
        await waitFor(() => expect(dialog.querySelector('[data-search-highlighted]')).toHaveAttribute('data-session-id', selectedId))
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith(selectedId, 'match-' + selectedId, 'text')

        searchSessionContent.mockResolvedValue({
            results: matches.filter(entry => entry.session.id !== selectedId), hasPotentiallyIncompleteResults: false,
        })
        act(refresh)
        await waitFor(() => expect(searchSessionContent).toHaveBeenCalledTimes(4))
        await waitFor(() => expect(within(dialog).getAllByRole('button', { name: /Same title.*Same text/ })).toHaveLength(1))
        expect(status).toBeEmptyDOMElement()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledTimes(1)
    })

    it('reconciles results across Rename, live updates, and disappearing matches', () => {
        const first = makeSession({ id: 'first', updatedAt: 200, metadata: { path: '/work/a', name: 'Project alpha' } })
        const second = makeSession({ id: 'second', updatedAt: 100, metadata: { path: '/work/b', name: 'Project beta' } })
        const onSelect = vi.fn()
        const api = { renameSession: vi.fn().mockResolvedValue(undefined) } as unknown as ApiClient
        let update: (sessions: SessionSummary[]) => void = () => {}
        function Search() {
            const [sessions, setSessions] = useState([first, second])
            update = setSessions
            return <SessionList
                sessions={sessions} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()}
                isLoading={false} api={api}
            />
        }
        renderWithProviders(<Search />)
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'project' } })
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        const highlighted = dialog.querySelector<HTMLButtonElement>('[data-search-highlighted]')!
        const firstKey = highlighted.dataset.searchResultKey
        fireEvent.contextMenu(highlighted)
        fireEvent.click(within(dialog).getByRole('menuitem', { name: 'Rename' }))
        expect(dialog).toHaveAttribute('aria-hidden', 'true')

        act(() => update([first, second].map(session => session.id === highlighted.dataset.sessionId
            ? session : { ...session, updatedAt: session.updatedAt + 1 })))
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
        expect(dialog.querySelector('[data-search-highlighted]')).toHaveAttribute('data-search-result-key', firstKey)

        act(() => update([{ ...first, metadata: { ...first.metadata!, path: '/work/c' } }, second]))
        expect(dialog.querySelector('[data-search-highlighted]')).toHaveAttribute('data-search-result-key', firstKey)
        expect(within(dialog).getByTestId('search-result-announcement')).not.toBeEmptyDOMElement()

        const selectedId = dialog.querySelector<HTMLButtonElement>('[data-search-highlighted]')!.dataset.sessionId
        act(() => update([first, second].map(session => session.id === selectedId ? {
            ...session, metadata: { ...session.metadata!, name: 'Renamed' },
        } : session)))
        expect(within(dialog).getByTestId('search-result-announcement')).toBeEmptyDOMElement()
        expect(dialog.querySelector('[data-search-highlighted]')).toBeNull()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()
        act(() => update([first, second]))
        expect(dialog.querySelector('[data-search-highlighted]')).toBeNull()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledOnce()
    })

    it('skips a group leader that is visible only to give a message match context', async () => {
        const leader = makeSession({ id: 'leader', active: true, metadata: { path: '/work/a', name: 'Project lead' } })
        const member = makeSession({
            id: 'member', active: true, metadata: { path: '/work/a', name: 'Worker', groupLeaderId: leader.id },
        })
        const onSelect = vi.fn()
        const api = {
            searchSessionContent: vi.fn().mockResolvedValue({
                results: [{ session: member, match: { messageId: 'worker-match', snippet: 'budget report', truncated: false } }],
                hasPotentiallyIncompleteResults: false,
            }),
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        renderWithProviders(
            <SessionList
                sessions={[leader, member]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={api}
            />
        )
        const dialog = screen.getByRole('dialog')
        const input = within(dialog).getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'budget' } })
        const match = await within(dialog).findByRole('button', { name: /Worker.*budget report/i })
        const leaderRow = within(dialog).getByRole('button', { name: /Project lead/i })
        expect(leaderRow).toBeVisible()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(match).toHaveAttribute('data-search-highlighted')
        expect(within(dialog).getByTestId('search-result-announcement')).toHaveTextContent('1/1')
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith('member', 'worker-match', 'budget')
        leaderRow.focus()
        fireEvent.keyDown(leaderRow, { key: 'Enter' })
        fireEvent.keyUp(leaderRow, { key: 'Enter' })
        expect(onSelect).toHaveBeenLastCalledWith('leader', undefined, 'budget')
    })

    it('keeps machine selection within the dialog and skips a leader from a filtered machine', () => {
        const filterKey = 'hapi-session-list-machine-filter'
        window.localStorage.setItem(filterKey, 'machine-2')
        const leader = makeSession({
            id: 'leader', active: true, metadata: { path: '/work/a', name: 'Project lead', machineId: 'machine-1' },
        })
        const member = makeSession({
            id: 'member', active: true,
            metadata: { path: '/work/a', name: 'Project worker', machineId: 'machine-2', groupLeaderId: leader.id },
        })
        const onSelect = vi.fn()
        renderWithProviders(
            <SessionList
                sessions={[leader, member]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={onSelect} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        const dialog = within(screen.getByRole('dialog'))
        const machineBar = dialog.getByRole('group', { name: 'Filter sessions by machine' })
        expect(machineBar.classList.contains('max-md:hidden')).toBe(false)
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'project' } })
        expect(dialog.getByRole('button', { name: /Project lead/i })).toBeVisible()
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        expect(dialog.getByRole('button', { name: /Project worker/i })).toHaveAttribute('data-search-highlighted')
        expect(dialog.getByTestId('search-result-announcement')).toHaveTextContent('1/1')
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyUp(input, { key: 'Enter' })
        expect(onSelect).toHaveBeenCalledWith('member', undefined, undefined)

        fireEvent.click(within(machineBar).getByRole('button', { name: /All/ }))
        expect(input).toHaveValue('project')
        expect(window.localStorage.getItem(filterKey)).toBe('machine-2')
        expect(dialog.getByTestId('search-result-announcement')).toHaveTextContent(/\/2/)
    })

    it('searches archived and read sessions without changing the sidebar view', async () => {
        localStorage.setItem('hapi-session-list-status', 'active')
        localStorage.setItem('hapi-session-list-unread-only', 'true')
        const session = makeSession({
            id: 'old', active: false, metadata: { path: '/work/a', name: 'Archived project' },
            contentRevision: 2, readState: { readRevision: 2, manualUnread: false, version: 1 },
        })
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: [{ session, match: { messageId: 'archived-match', snippet: 'older context', truncated: false } }],
            hasPotentiallyIncompleteResults: false,
        })
        const api = {
            searchSessionContent,
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        renderWithProviders(
            <SessionList
                sessions={[session]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={api}
            />
        )
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'archived' } })
        expect(screen.getByRole('button', { name: /Archived project/i })).toBeVisible()
        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        fireEvent.change(input, { target: { value: 'older' } })
        expect(await screen.findByRole('button', { name: /Archived project.*older context/i })).toBeVisible()
        expect(searchSessionContent).toHaveBeenCalledWith('older', expect.any(Number), expect.any(AbortSignal), ['old'])
        expect(localStorage.getItem('hapi-session-list-status')).toBe('active')
        expect(localStorage.getItem('hapi-session-list-unread-only')).toBe('true')
    })

    it('keeps the sidebar query when a result is clicked', () => {
        renderSessionList([
            makeSession({ id: 'dev', updatedAt: 200, metadata: { path: '/work/vela', name: 'Developer' } }),
            makeSession({ id: 'other', updatedAt: 100, metadata: { path: '/work/other', name: 'Other' } }),
        ])

        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'vela' } })
        expect(screen.queryByRole('button', { name: /^other\b/i })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: /Developer/ }))

        expect(screen.getByRole('searchbox')).toHaveValue('vela')
        expect(screen.queryByRole('button', { name: /^other\b/i })).toBeNull()
    })

    it('uses the configured dialog shortcut to cycle scope while preserving the query', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela' } })]}
                searchDialog={{ shortcut: 'alt+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )
        const scope = screen.getByTestId('session-list-search-scope')
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'vela' } })

        fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'metadata')

        fireEvent.keyDown(scope, { key: 'k', altKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'content')
        expect(input).toHaveFocus()
        expect(input).toHaveValue('vela')

        fireEvent.keyDown(input, { key: 'k', altKey: true, repeat: true })
        expect(scope).toHaveAttribute('data-search-scope', 'content')

        fireEvent.keyDown(input, { key: 'k', altKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'metadata')
        expect(input).toHaveValue('vela')
    })

    it('preserves reverse Tab navigation for a composer-only search shortcut', () => {
        renderWithProviders(
            <SessionList
                sessions={[makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela' } })]}
                searchDialog={{ shortcut: 'shift+Tab', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={null}
            />
        )
        const scope = screen.getByTestId('session-list-search-scope')
        const input = screen.getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })
        expect(scope).toHaveAttribute('data-search-scope', 'metadata')
        fireEvent.click(scope)
        expect(scope).toHaveAttribute('data-search-scope', 'content')
    })

    it('keeps the first-use scope tip in the sidebar and outside the modal flow', () => {
        const session = makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela' } })
        const modal = renderWithProviders(
            <SessionList
                sessions={[session]} searchDialog={{ shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() }}
                onSelect={vi.fn()} onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} api={null}
            />
        )
        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        expect(screen.getByTestId('session-list-search-scope')).toHaveAttribute('data-search-scope', 'content')
        expect(screen.queryByRole('button', { name: 'Got it' })).toBeNull()
        expect(window.localStorage.getItem('hapi.fue.v1.session-list-search-scope')).toBeNull()
        modal.unmount()

        renderSessionList([session])
        fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        fireEvent.click(screen.getByTestId('session-list-search-scope'))
        expect(screen.getByRole('button', { name: 'Got it' })).toBeVisible()
    })

    it.each(['sidebar', 'dialog'])('passes the matching message to session selection from the %s', async (surface) => {
        const session = makeSession({ id: 'dev', active: true, metadata: { path: '/work/vela', name: 'Developer' } })
        const onSelect = vi.fn()
        const searchSessionContent = vi.fn().mockResolvedValue({
            results: [{ session, match: { messageId: 'message-1', snippet: 'Update the budget', truncated: false } }],
            hasPotentiallyIncompleteResults: false,
        })
        const api = {
            searchSessionContent,
            getFeatures: vi.fn().mockResolvedValue({ githubPrAwareness: { enabled: false, source: 'default' } }),
        } as unknown as ApiClient
        renderWithProviders(
            <SessionList
                sessions={[session]}
                searchDialog={surface === 'dialog' ? { shortcut: 'mod+k', onClose: vi.fn(), onCloseAutoFocus: vi.fn() } : undefined}
                onSelect={onSelect}
                onNewSession={vi.fn()}
                onRefresh={vi.fn()}
                isLoading={false}
                api={api}
            />
        )
        if (surface === 'sidebar') fireEvent.click(screen.getByRole('button', { name: SEARCH_LABEL }))
        const input = screen.getByRole('searchbox')
        if (surface === 'dialog') fireEvent.keyDown(input, { key: 'k', ctrlKey: true })
        else fireEvent.click(screen.getByTestId('session-list-search-scope'))
        fireEvent.change(input, { target: { value: 'budget' } })
        const result = await screen.findByRole('button', { name: /Developer.*Update the budget/ })
        if (surface === 'dialog') {
            fireEvent.keyDown(input, { key: 'ArrowDown' })
            expect(within(screen.getByRole('dialog')).getByTestId('search-result-announcement')).toHaveTextContent('Developer: Update the budget')
            fireEvent.keyDown(input, { key: 'Enter' })
            fireEvent.keyUp(input, { key: 'Enter' })
        } else fireEvent.click(result)
        expect(onSelect).toHaveBeenCalledWith('dev', 'message-1', 'budget')
    })
})
