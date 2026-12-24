import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { SessionsResponse, SessionSummary } from '@/types/api'
import { useSessions } from '@/hooks/queries/useSessions'
import { I18nProvider } from '@/lib/i18n-context'
import { en, ru, zhCN } from '@/lib/locales'
import { queryKeys } from '@/lib/query-keys'
import { markSessionSeen } from '@/lib/sessionLastSeen'
import { ToastProvider, useToast, type Toast } from '@/lib/toast-context'
import { DEFAULT_SESSION_PREVIEW_LIMIT } from '@/hooks/useSessionPreviewLimit'
import { SessionList } from './SessionList'

beforeEach(() => {
    localStorage.clear()
})

afterEach(cleanup)

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: true,
        thinking: false,
        activeAt: 0,
        updatedAt: Date.now(),
        metadata: { path: '/work/app', name: `Title ${overrides.id}` },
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
        ...overrides,
    }
}

let toasts: Toast[] = []
function ToastProbe() {
    toasts = useToast().toasts
    return null
}

function renderList(
    sessions: SessionSummary[],
    api: Partial<ApiClient>,
    options: { client?: QueryClient; selectedSessionId?: string | null } = {}
) {
    toasts = []
    const client = options.client ?? new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    const renderTree = (nextSessions: SessionSummary[]) => (
        <QueryClientProvider client={client}>
            <ToastProvider>
                <I18nProvider>
                    <ToastProbe />
                    <SessionList
                        sessions={nextSessions}
                        selectedSessionId={options.selectedSessionId ?? null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader={false}
                        api={api as ApiClient}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    const view = render(renderTree(sessions))
    return {
        ...view,
        rerenderSessions: (nextSessions: SessionSummary[]) => view.rerender(renderTree(nextSessions)),
    }
}

// Lets the unpin request settle and the list re-render before the refreshed
// sessions arrive, the usual order after the mutation's query invalidation.
async function settleBeforeRefresh(finishUnpin: () => void) {
    await act(async () => finishUnpin())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Unpin' })).toBeEnabled())
}

describe('session row hover unpin', () => {
    it.each([
        ['project-pinned', { pinned: true }],
        ['globally-pinned', { globalPinned: true }],
    ])('shows Unpin for a %s row and calls setSessionPinMode with none', async (_label, overrides) => {
        const setSessionPinMode = vi.fn(async () => {})
        renderList(
            [makeSession({ id: 'pinned-row', ...overrides })],
            { setSessionPinMode }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument()

        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('pinned-row', 'none'))
    })

    it('shows Unpin for an inactive pinned row (without Archive)', () => {
        renderList(
            [makeSession({ id: 'inactive-pinned', active: false, pinned: true })],
            {}
        )

        expect(screen.getByRole('button', { name: 'Unpin' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull()
    })

    it('shows no Unpin button for unpinned rows', () => {
        renderList(
            [
                makeSession({ id: 'active-unpinned', active: true }),
                makeSession({ id: 'inactive-unpinned', active: false }),
            ],
            {}
        )

        expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull()
    })

    it('disables the Unpin button while pending and keeps the spinner when moving out of the pinned section', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [makeSession({ id: 'global-pin', active: false, globalPinned: true })],
            { setSessionPinMode },
            { client, selectedSessionId: 'global-pin' }
        )

        fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        const pendingButton = screen.getByRole('button', { name: 'Unpin' })
        expect(pendingButton).toBeDisabled()
        expect(pendingButton.closest('.session-list-row')).toHaveAttribute('data-quick-action-pending', '')

        // Clearing globalPinned moves the row from the pinned section into its
        // project group (kept open because it is selected), mounting a fresh row.
        rerenderSessions([makeSession({ id: 'global-pin', active: false, globalPinned: false })])
        const remountedPendingButton = screen.getByRole('button', { name: 'Unpin' })
        expect(remountedPendingButton).toBeDisabled()
        expect(remountedPendingButton.closest('.session-list-row')).toHaveAttribute('data-quick-action-pending', '')

        await act(async () => finishUnpin())
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
    })

    it('preserves focus on the row when unpinning moves it out of the pinned section', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({ id: 'global-pin', active: true, globalPinned: true }),
                makeSession({ id: 'other', active: true }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        expect(document.activeElement).toBe(unpinButton)

        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({ id: 'global-pin', active: true, globalPinned: false }),
            makeSession({ id: 'other', active: true }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        const movedRowButton = screen.getByRole('button', { name: /Title global-pin/ })
        expect(document.activeElement).toBe(movedRowButton)
    })

    it('preserves focus and spinner when a row remounts out of the pinned section while still pending', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({ id: 'global-pin', active: true, globalPinned: true }),
                makeSession({ id: 'other', active: true }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        rerenderSessions([
            makeSession({ id: 'global-pin', active: true, globalPinned: false }),
            makeSession({ id: 'other', active: true }),
        ])
        expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title global-pin/ }))
        expect(screen.getByRole('button', { name: 'Unpin' })).toBeDisabled()

        await act(async () => finishUnpin())
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title global-pin/ }))
    })

    it('expands a collapsed destination project and preserves focus when keyboard-unpinning an unselected read inactive global pin', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        markSessionSeen('global-pin', 1000)
        markSessionSeen('quiet-old', 900)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'global-pin',
                    active: false,
                    globalPinned: true,
                    updatedAt: 1000,
                    metadata: { path: '/work/quiet', name: 'Title global-pin' },
                }),
                makeSession({
                    id: 'quiet-old',
                    active: false,
                    updatedAt: 900,
                    metadata: { path: '/work/quiet', name: 'Quiet old' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        expect(screen.queryByRole('button', { name: /Quiet old/ })).toBeNull()

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'global-pin',
                active: false,
                globalPinned: false,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title global-pin' },
            }),
            makeSession({
                id: 'quiet-old',
                active: false,
                updatedAt: 900,
                metadata: { path: '/work/quiet', name: 'Quiet old' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        const movedRowButton = screen.getByRole('button', { name: /Title global-pin/ })
        expect(document.activeElement).toBe(movedRowButton)
    })

    it('expands a collapsed Blocked section and preserves focus when keyboard-unpinning a globally pinned blocker (cold-review round 25)', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const now = Date.now()
        markSessionSeen('global-pin-blocked', now)
        markSessionSeen('already-blocked', now - 100)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'global-pin-blocked',
                    active: false,
                    globalPinned: true,
                    updatedAt: now,
                    lastNotify: { status: 'blocked', at: now, note: 'needs a decision' },
                }),
                makeSession({
                    id: 'already-blocked',
                    active: false,
                    updatedAt: now - 100,
                    lastNotify: { status: 'blocked', at: now - 100, note: 'stuck' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        // Collapse Blocked before the unpin, matching the finding's own
        // framing ("When Blocked is collapsed..."). `.collapsible-panel`
        // only unmounts its children once a CSS transition settles (not
        // simulated in jsdom), so `data-open` is the collapsed signal here —
        // same convention as the directory-group collapse tests.
        const blockedHeader = screen.getByTitle('Blocked')
        fireEvent.click(blockedHeader)
        const blockedPanel = blockedHeader.nextElementSibling as HTMLElement
        expect(blockedPanel.getAttribute('data-open')).toBeNull()

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin-blocked', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'global-pin-blocked',
                active: false,
                globalPinned: false,
                updatedAt: now,
                lastNotify: { status: 'blocked', at: now, note: 'needs a decision' },
            }),
            makeSession({
                id: 'already-blocked',
                active: false,
                updatedAt: now - 100,
                lastNotify: { status: 'blocked', at: now - 100, note: 'stuck' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(blockedPanel.getAttribute('data-open')).toBe('true')
        const movedRowButton = screen.getByRole('button', { name: /Title global-pin-blocked/ })
        expect(document.activeElement).toBe(movedRowButton)
        expect(screen.getByRole('button', { name: /Title already-blocked/ })).toBeTruthy()
    })

    it('opens the folded member list and preserves focus when keyboard-unpinning a group member', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        markSessionSeen('member-pin', 1000)
        markSessionSeen('leader', 900)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const sessions = (globalPinned: boolean) => [
            makeSession({
                id: 'member-pin',
                active: false,
                globalPinned,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title member-pin', groupLeaderId: 'leader' },
            }),
            makeSession({
                id: 'leader',
                active: false,
                updatedAt: 900,
                metadata: { path: '/work/quiet', name: 'Group leader' },
            }),
        ]
        const { rerenderSessions } = renderList(sessions(true), { setSessionPinMode }, { client })

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('member-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions(sessions(false))

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(screen.getByRole('button', { name: /\d+ members?\b/ })).toHaveAttribute('aria-expanded', 'true')
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title member-pin/ })))
    })

    it('reveals Blocked and preserves focus when keyboard-unpinning a pinned member whose leader is blocked (#1996)', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const now = Date.now()
        markSessionSeen('member-pin', now)
        markSessionSeen('leader', now - 100)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const sessions = (globalPinned: boolean) => [
            makeSession({
                id: 'member-pin',
                active: false,
                globalPinned,
                updatedAt: now,
                metadata: { path: '/work/quiet', name: 'Title member-pin', groupLeaderId: 'leader' },
            }),
            makeSession({
                id: 'leader',
                active: false,
                updatedAt: now - 100,
                lastNotify: { status: 'blocked', at: now - 100, note: 'stuck' },
                metadata: { path: '/work/quiet', name: 'Group leader' },
            }),
        ]
        const { rerenderSessions } = renderList(sessions(true), { setSessionPinMode }, { client })

        // The member itself is not blocked — only its leader is — so the
        // reveal branch must resolve the destination from the leader's ID,
        // not the unpinned member's own ID.
        const blockedHeader = screen.getByTitle('Blocked')
        fireEvent.click(blockedHeader)
        const blockedPanel = blockedHeader.nextElementSibling as HTMLElement
        expect(blockedPanel.getAttribute('data-open')).toBeNull()

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('member-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions(sessions(false))

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(blockedPanel.getAttribute('data-open')).toBe('true')
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title member-pin/ })))
    })

    it('reopens a filtered-collapsed Blocked section and preserves focus on keyboard unpin (#1996)', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const now = Date.now()
        markSessionSeen('global-pin-blocked-2', now)
        markSessionSeen('already-blocked-2', now - 100)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const sessions = (globalPinned: boolean) => [
            makeSession({
                id: 'global-pin-blocked-2',
                active: true,
                backgroundTaskCount: 1,
                globalPinned,
                updatedAt: now,
                lastNotify: { status: 'blocked', at: now, note: 'needs a decision' },
            }),
            makeSession({
                id: 'already-blocked-2',
                // `active && thinking` reads as a live turn, not a report to
                // trust (sessionAttention's own guard) — backgroundTaskCount
                // satisfies "Working only" without contradicting "blocked".
                active: true,
                backgroundTaskCount: 1,
                updatedAt: now - 100,
                lastNotify: { status: 'blocked', at: now - 100, note: 'stuck' },
            }),
        ]
        const { rerenderSessions } = renderList(sessions(true), { setSessionPinMode }, { client })

        // Working only puts Blocked's effective collapse behind the
        // *temporary* filter fold (filterBlockedSectionCollapsed), not the
        // persistent one the round-25 test above exercises — the layout
        // effect's own dependency array must track the effective value, not
        // just the regular (persistent) one, or it never re-runs once the
        // temporary fold flips.
        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        fireEvent.keyDown(screen.getByRole('menu', { name: 'Sort and filter' }), { key: 'Escape' })
        const blockedHeader = screen.getByTitle('Blocked')
        fireEvent.click(blockedHeader)
        const blockedPanel = blockedHeader.nextElementSibling as HTMLElement
        expect(blockedPanel.getAttribute('data-open')).toBeNull()

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin-blocked-2', 'none'))

        await settleBeforeRefresh(finishUnpin)
        rerenderSessions(sessions(false))

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(screen.getByTitle('Blocked').nextElementSibling?.getAttribute('data-open')).toBe('true')
        const movedRowButton = screen.getByRole('button', { name: /Title global-pin-blocked-2/ })
        expect(document.activeElement).toBe(movedRowButton)
    })

    it('resolves a blocked member into Blocked directly even when its leader is separately pinned (#1996)', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const now = Date.now()
        markSessionSeen('member-blocked', now)
        markSessionSeen('leader-pinned', now - 100)
        markSessionSeen('already-blocked', now - 200)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const sessions = (globalPinned: boolean) => [
            makeSession({
                id: 'member-blocked',
                active: false,
                globalPinned,
                updatedAt: now,
                lastNotify: { status: 'blocked', at: now, note: 'stuck' },
                metadata: { path: '/work/quiet', name: 'Title member-blocked', groupLeaderId: 'leader-pinned' },
            }),
            makeSession({
                id: 'leader-pinned',
                active: false,
                globalPinned: true,
                updatedAt: now - 100,
                metadata: { path: '/work/quiet', name: 'Group leader' },
            }),
            // Pinned sessions do not populate Blocked until unpinned — this
            // unrelated, already-unpinned blocker is what makes the Blocked
            // section exist at all before the keyboard unpin below.
            makeSession({
                id: 'already-blocked',
                active: false,
                updatedAt: now - 200,
                lastNotify: { status: 'blocked', at: now - 200, note: 'stuck too' },
                metadata: { path: '/work/other', name: 'Already blocked' },
            }),
        ]
        const { rerenderSessions } = renderList(sessions(true), { setSessionPinMode }, { client })

        // The member is both pinned and blocked; its leader is separately
        // pinned. The reveal branch must not stop at the leader's own
        // globally-pinned check — the member floats into Blocked on its own.
        const blockedHeader = screen.getByTitle('Blocked')
        fireEvent.click(blockedHeader)
        const blockedPanel = blockedHeader.nextElementSibling as HTMLElement
        expect(blockedPanel.getAttribute('data-open')).toBeNull()

        const memberRow = document.querySelector('[data-session-row-id="member-blocked"]') as HTMLElement
        const unpinButton = within(memberRow).getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('member-blocked', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions(sessions(false))

        await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Unpin' })).toHaveLength(1))
        expect(blockedPanel.getAttribute('data-open')).toBe('true')
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title member-blocked/ })))
    })

    it('preserves focus when keyboard-unpinning a member into a filtered In progress section (#1996)', async () => {
        localStorage.setItem('hapi-pin-in-progress-sessions', 'all')
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const now = Date.now()
        markSessionSeen('member-work', now)
        markSessionSeen('leader-work', now - 100)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const sessions = (globalPinned: boolean) => [
            makeSession({
                id: 'member-work',
                active: true,
                backgroundTaskCount: 1,
                globalPinned,
                updatedAt: now,
                metadata: { path: '/work/quiet', name: 'Title member-work', groupLeaderId: 'leader-work' },
            }),
            makeSession({
                id: 'leader-work',
                active: true,
                backgroundTaskCount: 1,
                updatedAt: now - 100,
                metadata: { path: '/work/quiet', name: 'Working leader' },
            }),
        ]
        const { rerenderSessions } = renderList(sessions(true), { setSessionPinMode }, { client })

        fireEvent.click(screen.getByRole('button', { name: 'Sort and filter' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Working only' }))
        fireEvent.keyDown(screen.getByRole('menu', { name: 'Sort and filter' }), { key: 'Escape' })

        const runningHeader = screen.getByTitle('In progress')
        fireEvent.click(runningHeader)
        const runningPanel = runningHeader.nextElementSibling as HTMLElement
        expect(runningPanel.getAttribute('data-open')).toBeNull()

        const memberRow = document.querySelector('[data-session-row-id="member-work"]') as HTMLElement
        const unpinButton = within(memberRow).getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('member-work', 'none'))

        await settleBeforeRefresh(finishUnpin)
        rerenderSessions(sessions(false))

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(screen.getByTitle('In progress').nextElementSibling?.getAttribute('data-open')).toBe('true')
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title member-work/ })))
    })

    it('reveals a destination row past the preview limit and preserves focus on keyboard unpin', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const newerSessions = Array.from({ length: DEFAULT_SESSION_PREVIEW_LIMIT + 1 }, (_, i) => {
            const updatedAt = 2000 + i
            markSessionSeen(`busy-${i}`, updatedAt)
            return makeSession({
                id: `busy-${i}`,
                active: i === 0,
                updatedAt,
                metadata: { path: '/work/quiet', name: `Busy ${i}` },
            })
        })
        markSessionSeen('global-pin', 1000)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'global-pin',
                    active: false,
                    globalPinned: true,
                    updatedAt: 1000,
                    metadata: { path: '/work/quiet', name: 'Title global-pin' },
                }),
                ...newerSessions,
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'global-pin',
                active: false,
                globalPinned: false,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title global-pin' },
            }),
            ...newerSessions,
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        const movedRowButton = screen.getByRole('button', { name: /Title global-pin/ })
        expect(document.activeElement).toBe(movedRowButton)
    })

    it('keeps following a settled project pin while another session updates before the list refreshes', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const newerSessions = Array.from({ length: DEFAULT_SESSION_PREVIEW_LIMIT + 1 }, (_, i) => {
            const updatedAt = 2000 + i
            markSessionSeen(`busy-${i}`, updatedAt)
            return makeSession({
                id: `busy-${i}`,
                active: i === 0,
                updatedAt,
                metadata: { path: '/work/quiet', name: `Busy ${i}` },
            })
        })
        markSessionSeen('project-pin', 1000)
        const sessions = (pinned: boolean) => [
            makeSession({
                id: 'project-pin',
                active: false,
                pinned,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title project-pin' },
            }),
            ...newerSessions,
        ]
        const initial = sessions(true)
        const { rerenderSessions } = renderList(initial, { setSessionPinMode })

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('project-pin', 'none'))

        await settleBeforeRefresh(finishUnpin)
        // Another session changes first; the pinned row is still the old one.
        rerenderSessions([initial[0]!, { ...initial[1]!, updatedAt: 3000 }, ...initial.slice(2)])
        rerenderSessions(sessions(false))

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title project-pin/ }))
    })

    it('keeps a project group open when keyboard-unpinning its sole unselected read inactive project pin', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        markSessionSeen('project-pin', 1000)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'project-pin',
                    active: false,
                    pinned: true,
                    updatedAt: 1000,
                    metadata: { path: '/work/quiet', name: 'Title project-pin' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('project-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'project-pin',
                active: false,
                pinned: false,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title project-pin' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(screen.getByTitle('/work/quiet')).toHaveAttribute('aria-expanded', 'true')
        expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title project-pin/ }))
    })

    it('expands the destination to keep keyboard focus when keyboard-unpinning an unselected unread inactive project pin', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'unread-project-pin',
                    active: false,
                    pinned: true,
                    updatedAt: 1000,
                    metadata: { path: '/work/quiet', name: 'Title unread-project-pin' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton, { detail: 0 })
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('unread-project-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'unread-project-pin',
                active: false,
                pinned: false,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title unread-project-pin' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(screen.getByTitle('/work/quiet')).toHaveAttribute('aria-expanded', 'true')
        const unreadRow = document.querySelector<HTMLElement>('[data-session-row-id="unread-project-pin"]')
        expect(unreadRow).not.toBeNull()
        const unreadPreviewButton = unreadRow!.querySelector<HTMLButtonElement>('button[data-session-scroll-anchor]')
        expect(unreadPreviewButton).not.toBeNull()
        // No ancestor panel of the row is folding closed, so it stays visible.
        expect(unreadRow!.closest('.collapsible-panel:not([data-open])')).toBeNull()
        expect(unreadRow!.closest('.collapsible-panel')).toHaveAttribute('data-open')

        expect(unreadRow!.isConnected).toBe(true)
        expect(document.activeElement).not.toBe(document.body)
        expect(document.activeElement).toBe(unreadPreviewButton)
    })

    it('moves focus to a visible fallback instead of document.body if the unpinned row disappears from the list', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'stub-pin',
                    active: false,
                    globalPinned: true,
                    hasConversationContent: false,
                    metadata: { path: '/work/quiet' },
                }),
                makeSession({
                    id: 'other',
                    active: true,
                    metadata: { path: '/work/other', name: 'Other session' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton)
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('stub-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'stub-pin',
                active: false,
                globalPinned: false,
                hasConversationContent: false,
                metadata: { path: '/work/quiet' },
            }),
            makeSession({
                id: 'other',
                active: true,
                metadata: { path: '/work/other', name: 'Other session' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(document.activeElement).not.toBe(document.body)
        expect(document.activeElement).toBe(screen.getByRole('button', { name: /Other session/ }))
    })

    it('does not expand a collapsed destination project or steal focus on mouse-click unpin', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        markSessionSeen('global-pin', 1000)
        markSessionSeen('quiet-old', 900)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'global-pin',
                    active: false,
                    globalPinned: true,
                    updatedAt: 1000,
                    metadata: { path: '/work/quiet', name: 'Title global-pin' },
                }),
                makeSession({
                    id: 'quiet-old',
                    active: false,
                    updatedAt: 900,
                    metadata: { path: '/work/quiet', name: 'Quiet old' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        // Chromium/Firefox focus the button on mousedown before dispatching click with detail >= 1.
        fireEvent.mouseDown(unpinButton)
        unpinButton.focus()
        fireEvent.click(unpinButton, { detail: 1 })
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'global-pin',
                active: false,
                globalPinned: false,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title global-pin' },
            }),
            makeSession({
                id: 'quiet-old',
                active: false,
                updatedAt: 900,
                metadata: { path: '/work/quiet', name: 'Quiet old' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(screen.queryByRole('button', { name: /Quiet old/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /Title global-pin/ })).toBeNull()
    })

    it('expands a collapsed destination project and preserves focus on keyboard activation (detail 0)', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        markSessionSeen('global-pin', 1000)
        markSessionSeen('quiet-old', 900)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'global-pin',
                    active: false,
                    globalPinned: true,
                    updatedAt: 1000,
                    metadata: { path: '/work/quiet', name: 'Title global-pin' },
                }),
                makeSession({
                    id: 'quiet-old',
                    active: false,
                    updatedAt: 900,
                    metadata: { path: '/work/quiet', name: 'Quiet old' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton, { detail: 0 })
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'global-pin',
                active: false,
                globalPinned: false,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title global-pin' },
            }),
            makeSession({
                id: 'quiet-old',
                active: false,
                updatedAt: 900,
                metadata: { path: '/work/quiet', name: 'Quiet old' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        const movedRowButton = screen.getByRole('button', { name: /Title global-pin/ })
        expect(document.activeElement).toBe(movedRowButton)
    })

    it('skips rows inside a closing CollapsiblePanel when falling back after disappearance', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        markSessionSeen('stub-pin', 3000)
        markSessionSeen('closing-row', 2000)
        markSessionSeen('visible-other', 1000)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const sessions = [
            makeSession({
                id: 'stub-pin',
                active: false,
                globalPinned: true,
                hasConversationContent: false,
                updatedAt: 3000,
                metadata: { path: '/work/stub' },
            }),
            makeSession({
                id: 'closing-row',
                active: false,
                updatedAt: 2000,
                metadata: { path: '/work/alpha', name: 'Closing row' },
            }),
            makeSession({
                id: 'visible-other',
                active: false,
                updatedAt: 1000,
                metadata: { path: '/work/zeta', name: 'Visible other' },
            }),
        ]
        const { rerenderSessions } = renderList(sessions, { setSessionPinMode }, { client })

        // Expand both inactive groups, then collapse alpha without firing transitionend
        // so closing-row stays mounted inside `.collapsible-panel:not([data-open])`.
        const alphaToggle = screen.getAllByRole('button', { name: /alpha/i })[0]!
        const zetaToggle = screen.getAllByRole('button', { name: /zeta/i })[0]!
        fireEvent.click(alphaToggle)
        fireEvent.click(zetaToggle)
        expect(screen.getByRole('button', { name: /Closing row/ })).toBeTruthy()
        expect(screen.getByRole('button', { name: /Visible other/ })).toBeTruthy()

        fireEvent.click(alphaToggle)
        expect(document.querySelector('.collapsible-panel:not([data-open]) [data-session-row-id="closing-row"]')).not.toBeNull()

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton, { detail: 0 })
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('stub-pin', 'none'))

        await act(async () => finishUnpin())
        rerenderSessions([
            makeSession({
                id: 'stub-pin',
                active: false,
                globalPinned: false,
                hasConversationContent: false,
                updatedAt: 3000,
                metadata: { path: '/work/stub' },
            }),
            sessions[1]!,
            sessions[2]!,
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(document.activeElement).toBe(screen.getByRole('button', { name: /Visible other/ }))
    })

    it('clears quickUnpinFocusRef when mutation settles even if pin flags stay true', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        markSessionSeen('global-pin', 1000)
        markSessionSeen('quiet-old', 900)
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        const { rerenderSessions } = renderList(
            [
                makeSession({
                    id: 'global-pin',
                    active: false,
                    globalPinned: true,
                    updatedAt: 1000,
                    metadata: { path: '/work/quiet', name: 'Title global-pin' },
                }),
                makeSession({
                    id: 'quiet-old',
                    active: false,
                    updatedAt: 900,
                    metadata: { path: '/work/quiet', name: 'Quiet old' },
                }),
            ],
            { setSessionPinMode },
            { client }
        )

        const unpinButton = screen.getByRole('button', { name: 'Unpin' })
        unpinButton.focus()
        fireEvent.click(unpinButton, { detail: 0 })
        await waitFor(() => expect(setSessionPinMode).toHaveBeenCalledWith('global-pin', 'none'))

        // Mutation settles, but the refreshed list still has globalPinned true (e.g. another client re-pinned).
        const repinned = [
            makeSession({
                id: 'global-pin',
                active: false,
                globalPinned: true,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title global-pin (re-pinned)' },
            }),
            makeSession({
                id: 'quiet-old',
                active: false,
                updatedAt: 900,
                metadata: { path: '/work/quiet', name: 'Quiet old' },
            }),
        ]
        client.setQueryData<SessionsResponse>(queryKeys.sessions, { sessions: repinned })
        await act(async () => finishUnpin())
        rerenderSessions(repinned)

        // Later, another client unpins the session; collapsed destination must stay collapsed.
        rerenderSessions([
            makeSession({
                id: 'global-pin',
                active: false,
                globalPinned: false,
                updatedAt: 1000,
                metadata: { path: '/work/quiet', name: 'Title global-pin (re-pinned)' },
            }),
            makeSession({
                id: 'quiet-old',
                active: false,
                updatedAt: 900,
                metadata: { path: '/work/quiet', name: 'Quiet old' },
            }),
        ])

        await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
        expect(screen.queryByRole('button', { name: /Quiet old/ })).toBeNull()
    })

    describe('with the sessions query', () => {
        const pinnedRow = (globalPinned: boolean) => makeSession({
            id: 'global-pin',
            active: false,
            globalPinned,
            updatedAt: 1000,
            metadata: { path: '/work/quiet', name: 'Title global-pin' },
        })
        const quietRow = () => makeSession({
            id: 'quiet-old',
            active: false,
            updatedAt: 900,
            metadata: { path: '/work/quiet', name: 'Quiet old' },
        })

        // Renders the list from the real query and keyboard-unpins the global
        // pin, stopping with the request settled and its refetch in flight.
        async function unpinUntilRefetch() {
            markSessionSeen('global-pin', 1000)
            markSessionSeen('quiet-old', 900)
            const refetch: { resolve: (response: SessionsResponse) => void; reject: (error: Error) => void } = {
                resolve: () => {},
                reject: () => {},
            }
            const getSessions = vi.fn(() => new Promise<SessionsResponse>((resolve, reject) => {
                refetch.resolve = resolve
                refetch.reject = reject
            })).mockResolvedValueOnce({ sessions: [pinnedRow(true), quietRow()] })
            const api = {
                getSessions,
                setSessionPinMode: vi.fn(async () => {}),
            } as unknown as ApiClient
            const client = new QueryClient({
                defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
            })
            function QueriedList() {
                const { sessions } = useSessions(api)
                return (
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn()}
                        isLoading={false}
                        renderHeader={false}
                        api={api}
                    />
                )
            }
            render(
                <QueryClientProvider client={client}>
                    <ToastProvider>
                        <I18nProvider>
                            <QueriedList />
                        </I18nProvider>
                    </ToastProvider>
                </QueryClientProvider>
            )

            const unpinButton = await screen.findByRole('button', { name: 'Unpin' })
            unpinButton.focus()
            fireEvent.click(unpinButton, { detail: 0 })
            await waitFor(() => expect(getSessions).toHaveBeenCalledTimes(2))
            await waitFor(() => expect(screen.getByRole('button', { name: 'Unpin' })).toBeEnabled())
            return {
                client,
                refetch,
                cachedRow: () => client.getQueryData<SessionsResponse>(queryKeys.sessions)
                    ?.sessions.find((session) => session.id === 'global-pin'),
            }
        }

        // Another client unpins the row later: it moves into its collapsed
        // project, which must stay collapsed.
        async function expectLaterUnpinIgnored(client: QueryClient) {
            act(() => {
                client.setQueryData<SessionsResponse>(queryKeys.sessions, { sessions: [pinnedRow(false), quietRow()] })
            })
            await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
            expect(screen.queryByRole('button', { name: /Title global-pin/ })).toBeNull()
            expect(screen.queryByRole('button', { name: /Quiet old/ })).toBeNull()
        }

        it('keeps following the row when a live patch replaces its summary before the refetch completes', async () => {
            const { client, refetch, cachedRow } = await unpinUntilRefetch()

            const before = cachedRow()
            act(() => {
                client.setQueryData<SessionsResponse>(queryKeys.sessions, (previous) => previous && ({
                    ...previous,
                    sessions: previous.sessions.map((session) =>
                        session.id === 'global-pin' ? { ...session, model: 'patched-model' } : session),
                }))
            })
            expect(cachedRow()).not.toBe(before)
            expect(cachedRow()?.globalPinned).toBe(true)
            // Let the list render the patched, still pinned row.
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

            await act(async () => refetch.resolve({ sessions: [pinnedRow(false), quietRow()] }))

            await waitFor(() => expect(screen.queryByRole('button', { name: 'Unpin' })).toBeNull())
            expect(document.activeElement).toBe(screen.getByRole('button', { name: /Title global-pin/ }))
        })

        it('stops following when the completed refetch reuses the still pinned summary', async () => {
            const { client, refetch, cachedRow } = await unpinUntilRefetch()

            const before = cachedRow()
            await act(async () => refetch.resolve({ sessions: [pinnedRow(true), quietRow()] }))
            await waitFor(() => expect(client.isFetching()).toBe(0))
            expect(cachedRow()).toBe(before)

            await expectLaterUnpinIgnored(client)
        })

        it('stops following when the refetch fails', async () => {
            const { client, refetch } = await unpinUntilRefetch()

            await act(async () => refetch.reject(new Error('offline')))
            await waitFor(() => expect(client.isFetching()).toBe(0))

            await expectLaterUnpinIgnored(client)
        })
    })

    it('reports a failed unpin in a toast', async () => {
        const setSessionPinMode = vi.fn(async () => {
            throw new Error('network down')
        })
        renderList([makeSession({ id: 'pinned-row', pinned: true })], { setSessionPinMode })

        fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))
        await waitFor(() => expect(toasts.map(toast => [toast.title, toast.body])).toEqual([
            ['Could not update pin', 'network down']
        ]))
    })

    it('localizes session.action.unpin in every shipped locale', () => {
        expect(en['session.action.unpin']).toBe('Unpin')
        for (const [locale, dict] of [['zh-CN', zhCN], ['ru', ru]] as const) {
            expect(dict['session.action.unpin'], `${locale} should define the key`).toBeTruthy()
            expect(dict['session.action.unpin'], `${locale} should not ship the English copy`).not.toBe(en['session.action.unpin'])
        }
    })

    it('marks each row with its visible quick-action count and summary header/trailing hooks', () => {
        renderList(
            [
                makeSession({ id: 'active-pinned', active: true, pinned: true }),
                makeSession({ id: 'inactive-pinned', active: false, pinned: true }),
                makeSession({ id: 'active-unpinned', active: true, pinned: false }),
                makeSession({ id: 'inactive-unpinned', active: false, pinned: false }),
            ],
            {}
        )

        const rowFor = (id: string) => document.querySelector(`[data-session-row-id="${id}"]`)
        expect(rowFor('active-pinned')).toHaveAttribute('data-quick-action-count', '2')
        expect(rowFor('inactive-pinned')).toHaveAttribute('data-quick-action-count', '1')
        expect(rowFor('active-unpinned')).toHaveAttribute('data-quick-action-count', '1')
        expect(rowFor('inactive-unpinned')).not.toHaveAttribute('data-quick-action-count')

        expect(rowFor('active-pinned')?.querySelector('.session-row-header')).not.toBeNull()
        expect(rowFor('active-pinned')?.querySelector('.session-row-trailing')).not.toBeNull()
    })
})
