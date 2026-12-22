import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import {
    captureUnconfirmedArchiveSnapshot,
    clearCapturedUnconfirmedArchive,
    clearUnconfirmedArchive,
    DissolveGroupDialog,
    hasUnconfirmedArchive,
    useHasUnconfirmedArchive
} from './DissolveGroupDialog'

afterEach(() => cleanup())
beforeEach(() => window.localStorage.clear())

function makeSummary(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: true,
        thinking: false,
        activeAt: 0,
        updatedAt: Date.now(),
        metadata: { path: '/work/app', name: `Title ${overrides.id}` },
        metadataVersion: 1,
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
        ...overrides
    } as SessionSummary
}

describe('DissolveGroupDialog', () => {
    it('sends expectedGroupLeaderId and aborts dissolving the leader when a detached member returns 409 group-membership-changed', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const detachedMember = makeSummary({
            id: 'member-left',
            metadata: { path: '/work/app', name: 'Detached', groupLeaderId: 'leader-1' }
        })
        const stayingMember = makeSummary({
            id: 'member-stay',
            metadata: { path: '/work/app', name: 'Staying', groupLeaderId: 'leader-1' }
        })

        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null }) => {
            archiveCalls.push([id, opts])
            if (id === 'member-left') {
                throw new ApiError('Session group membership changed', 409, 'group-membership-changed')
            }
        })
        const getSessions = vi.fn(async () => ({ sessions: [leader, detachedMember, stayingMember] }))

        const queryClient = new QueryClient()
        const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[detachedMember, stayingMember]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession,
                                getSessions,
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

        await waitFor(() => expect(archiveCalls).toHaveLength(2))
        expect(archiveCalls).toEqual([
            ['member-left', { expectedGroupLeaderId: 'leader-1' }],
            ['member-stay', { expectedGroupLeaderId: 'leader-1' }]
        ])
        // Leader must not be archived after membership changed, and targets refresh.
        expect(getSessions).not.toHaveBeenCalled()
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: queryKeys.sessions })
        // Detached member must not remain in unconfirmed dissolve retries.
        expect(hasUnconfirmedArchive('scope-1', 'member-left')).toBe(false)
        expect(hasUnconfirmedArchive('scope-1', 'member-stay')).toBe(false)
        expect(window.localStorage.length).toBe(0)
    })

    it('verifies expectedGroupLeaderId null when archiving the leader after all members succeed', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-1',
            metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'leader-1' }
        })

        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null }) => {
            archiveCalls.push([id, opts])
        })
        const getSessions = vi.fn(async () => ({
            sessions: [leader, { ...member, active: false, metadata: { ...member.metadata, lifecycleState: 'archived' as const } }]
        }))

        const queryClient = new QueryClient()
        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession,
                                getSessions,
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

        await waitFor(() => expect(archiveCalls).toHaveLength(2))
        expect(archiveCalls).toEqual([
            ['member-1', { expectedGroupLeaderId: 'leader-1' }],
            ['leader-1', { expectedGroupLeaderId: null }]
        ])
    })

    it('retries an unconfirmed member archive after another member takes over leadership', async () => {
        const oldLeader = makeSummary({ id: 'old-leader' })
        const heir = makeSummary({
            id: 'heir',
            metadata: { path: '/work/app', name: 'Heir', groupLeaderId: 'old-leader' }
        })
        const flakyMember = makeSummary({
            id: 'member-flaky',
            metadata: { path: '/work/app', name: 'Flaky', groupLeaderId: 'old-leader' }
        })

        let failFlaky = true
        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null }) => {
            archiveCalls.push([id, opts])
            if (id === 'member-flaky' && failFlaky) {
                throw new Error('cleanup not confirmed')
            }
        })

        // 1. Dissolve under oldLeader leaves member-flaky unconfirmed while heir stays live.
        const firstRender = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={oldLeader}
                            members={[heir, flakyMember]}
                            leaderTitle="Old leader"
                            api={{
                                archiveSession,
                                getSessions: vi.fn(async () => ({ sessions: [oldLeader, heir, flakyMember] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveCalls).toHaveLength(2))
        expect(hasUnconfirmedArchive('scope-1', 'member-flaky')).toBe(true)
        expect(hasUnconfirmedArchive('scope-1', 'heir')).toBe(false)
        firstRender.unmount()

        // 2. Takeover promotes heir; member-flaky now reads as archived under heir.
        failFlaky = false
        archiveCalls.length = 0
        const promotedHeir = makeSummary({
            id: 'heir',
            metadata: { path: '/work/app', name: 'Heir' }
        })
        const movedArchivedMember = makeSummary({
            id: 'member-flaky',
            active: false,
            metadata: { path: '/work/app', name: 'Flaky', groupLeaderId: 'heir', lifecycleState: 'archived' }
        })
        const movedArchivedOldLeader = makeSummary({
            id: 'old-leader',
            active: false,
            metadata: { path: '/work/app', name: 'Old leader', groupLeaderId: 'heir', lifecycleState: 'archived' }
        })

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={promotedHeir}
                            members={[movedArchivedMember, movedArchivedOldLeader]}
                            leaderTitle="Heir"
                            api={{
                                archiveSession,
                                getSessions: vi.fn(async () => ({
                                    sessions: [promotedHeir, movedArchivedMember, movedArchivedOldLeader]
                                })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveCalls).toHaveLength(2))
        // New leader must retry the unconfirmed member before archiving itself.
        expect(archiveCalls).toEqual([
            ['member-flaky', { expectedGroupLeaderId: 'heir' }],
            ['heir', { expectedGroupLeaderId: null }]
        ])
        expect(hasUnconfirmedArchive('scope-1', 'member-flaky')).toBe(false)
        expect(hasUnconfirmedArchive('scope-1', 'heir')).toBe(false)
        expect(window.localStorage.length).toBe(0)
    })

    it('preserves pending cleanup retries written by the base client object format across upgrade and takeover', async () => {
        // Seed the exact `{ [oldLeaderId]: [memberId] }` format persisted by pre-upgrade clients.
        window.localStorage.setItem(
            'hapi.dissolve-unconfirmed.v1:scope-1',
            JSON.stringify({ 'old-leader': ['member-legacy'] })
        )

        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null }) => {
            archiveCalls.push([id, opts])
        })
        const heir = makeSummary({ id: 'heir' })
        const legacyMember = makeSummary({
            id: 'member-legacy',
            active: false,
            metadata: { path: '/work/app', name: 'Legacy', groupLeaderId: 'heir', lifecycleState: 'archived' }
        })

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={heir}
                            members={[legacyMember]}
                            leaderTitle="Heir"
                            api={{
                                archiveSession,
                                getSessions: vi.fn(async () => ({ sessions: [heir, legacyMember] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveCalls).toHaveLength(2))
        expect(archiveCalls).toEqual([
            ['member-legacy', { expectedGroupLeaderId: 'heir' }],
            ['heir', { expectedGroupLeaderId: null }]
        ])
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({})
    })

    it('preserves another group cleanup retry when a stale overlapping dissolve is rejected with 409', async () => {
        const oldLeader = makeSummary({ id: 'old-leader' })
        const staleMember = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'old-leader' }
        })
        const heir = makeSummary({ id: 'heir' })
        const movedMember = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'heir' }
        })

        let rejectStaleAttempt!: (err: Error) => void
        const staleArchive = vi.fn(() => new Promise<void>((_, reject) => {
            rejectStaleAttempt = reject
        }))
        const onStaleClose = vi.fn()

        // 1. Old tab starts dissolving old-leader; request stays in flight.
        const staleRender = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={oldLeader}
                            members={[staleMember]}
                            leaderTitle="Old leader"
                            api={{
                                archiveSession: staleArchive,
                                getSessions: vi.fn(async () => ({ sessions: [oldLeader, staleMember] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={onStaleClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(staleArchive).toHaveBeenCalledTimes(1))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)
        expect(window.localStorage.length).toBe(0)

        // 2. While stale request is in flight, new tab dissolves heir and fails to confirm cleanup.
        const newArchiveFail = vi.fn(async () => {
            throw new Error('cleanup not confirmed')
        })
        const onNewClose = vi.fn()
        const newRender = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={heir}
                            members={[movedMember]}
                            leaderTitle="Heir"
                            api={{
                                archiveSession: newArchiveFail,
                                getSessions: vi.fn(async () => ({ sessions: [heir, movedMember] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={onNewClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        const archiveButtons = screen.getAllByRole('button', { name: 'Archive' })
        fireEvent.click(archiveButtons[archiveButtons.length - 1]!)
        await waitFor(() => expect(onNewClose).toHaveBeenCalledTimes(1))
        expect(newArchiveFail).toHaveBeenCalledTimes(1)
        expect(window.localStorage.length).toBe(0)

        // 3. Old tab's request returns 409: only old tab's in-flight token is removed; heir's fallback retry stays intact.
        rejectStaleAttempt(new ApiError('Session group membership changed', 409, 'group-membership-changed'))
        await waitFor(() => expect(onStaleClose).toHaveBeenCalledTimes(1))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)
        expect(window.localStorage.length).toBe(0)
        staleRender.unmount()
        newRender.unmount()

        // 4. Subsequent dissolve under heir still retries member-a even though it now reads as archived.
        const retryCalls: Array<[string, { expectedGroupLeaderId?: string | null } | undefined]> = []
        const retryArchive = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null }) => {
            retryCalls.push([id, opts])
        })
        const archivedMovedMember = makeSummary({
            id: 'member-a',
            active: false,
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'heir', lifecycleState: 'archived' }
        })
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={heir}
                            members={[archivedMovedMember]}
                            leaderTitle="Heir"
                            api={{
                                archiveSession: retryArchive,
                                getSessions: vi.fn(async () => ({ sessions: [heir, archivedMovedMember] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(retryCalls).toHaveLength(2))
        expect(retryCalls).toEqual([
            ['member-a', { expectedGroupLeaderId: 'heir' }],
            ['heir', { expectedGroupLeaderId: null }]
        ])
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
        expect(window.localStorage.length).toBe(0)
    })

    it('preserves a sibling unconfirmed cleanup retry when a rejected stale dissolve returns 409', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        // Pre-upgrade legacy retry record already stored for member-a.
        const legacyKey = 'hapi.dissolve-unconfirmed.v1:scope-1'
        window.localStorage.setItem(legacyKey, JSON.stringify({ 'leader-1': ['member-a'] }))

        let rejectFirstAttempt!: (err: Error) => void
        const firstArchive = vi.fn(() => new Promise<void>((_, reject) => {
            rejectFirstAttempt = reject
        }))
        const onFirstClose = vi.fn()

        const firstRender = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: firstArchive,
                                getSessions: vi.fn(async () => ({ sessions: [leader, member] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={onFirstClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(firstArchive).toHaveBeenCalledTimes(1))
        // Dissolve keeps in-flight state in memory without writing new localStorage keys.
        expect(window.localStorage.length).toBe(1)

        // Member detaches before delayed request arrives; 409 clears only its in-flight token,
        // leaving the pre-existing retry intact.
        rejectFirstAttempt(new ApiError('Session group membership changed', 409, 'group-membership-changed'))
        await waitFor(() => expect(onFirstClose).toHaveBeenCalledTimes(1))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)
        expect(window.localStorage.getItem(legacyKey)).toBe(JSON.stringify({ 'leader-1': ['member-a'] }))

        firstRender.unmount()

        // Confirmed standalone retry clears the surviving legacy retry cleanly.
        clearUnconfirmedArchive('scope-1', 'member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
        expect(JSON.parse(window.localStorage.getItem(legacyKey) ?? '{}')).toEqual({})
    })

    it('only re-renders rows whose own unconfirmed archive retry state changes', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        let targetRenders = 0
        let unrelatedRenders = 0
        function RowProbe(props: { sessionId: string; onRender: () => void }) {
            props.onRender()
            const hasRetry = useHasUnconfirmedArchive('scope-1', props.sessionId)
            return <div data-testid={`probe-${props.sessionId}`}>{hasRetry ? 'retry' : 'none'}</div>
        }

        let finishArchive!: () => void
        const archiveSession = vi.fn(() => new Promise<void>((resolve) => {
            finishArchive = resolve
        }))

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <RowProbe sessionId="member-a" onRender={() => { targetRenders += 1 }} />
                        <RowProbe sessionId="unrelated-session" onRender={() => { unrelatedRenders += 1 }} />
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession,
                                getSessions: vi.fn(async () => ({ sessions: [leader, { ...member, active: false }] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        expect(targetRenders).toBe(1)
        expect(unrelatedRenders).toBe(1)

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(screen.getByTestId('probe-member-a')).toHaveTextContent('retry'))
        expect(targetRenders).toBe(2)
        expect(unrelatedRenders).toBe(1)

        finishArchive()
        await waitFor(() => expect(screen.getByTestId('probe-member-a')).toHaveTextContent('none'))
        expect(targetRenders).toBe(3)
        expect(unrelatedRenders).toBe(1)
    })

    it('preserves retries recorded after an in-place reopen when an earlier archive response succeeds late', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        // Pre-existing legacy retry before the delayed archive started.
        const legacyKey = 'hapi.dissolve-unconfirmed.v1:scope-1'
        window.localStorage.setItem(legacyKey, JSON.stringify({ 'leader-1': ['member-a'] }))

        let finishDelayedArchive!: () => void
        const archiveSession = vi.fn(() => new Promise<void>((resolve) => {
            finishDelayedArchive = resolve
        }))

        const view = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession,
                                getSessions: vi.fn(async () => ({ sessions: [leader, { ...member, active: false }] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(archiveSession).toHaveBeenCalledTimes(1))

        // While the first response is delayed, member-a reopens in place and a second dissolve
        // fails cleanup (recording a fresh in-memory fallback token for a pre-marker hub).
        const onFailClose = vi.fn()
        const failingView = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: vi.fn(async () => { throw new Error('Runner cleanup unconfirmed') }),
                                getSessions: vi.fn(async () => ({ sessions: [leader, member] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={onFailClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        const archiveButtons = screen.getAllByRole('button', { name: 'Archive' })
        fireEvent.click(archiveButtons[archiveButtons.length - 1]!)
        await waitFor(() => expect(onFailClose).toHaveBeenCalledTimes(1))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)
        failingView.unmount()

        // First archive's delayed success clears the older legacy entry but preserves the newer fallback retry.
        finishDelayedArchive()
        await waitFor(() => expect(JSON.parse(window.localStorage.getItem(legacyKey) ?? '{}')).toEqual({}))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        view.unmount()

        // Standalone snapshot clearing clears the surviving fallback retry cleanly.
        const standaloneSnapshot = captureUnconfirmedArchiveSnapshot('scope-1', 'member-a')
        clearCapturedUnconfirmedArchive(standaloneSnapshot)
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
    })

    it('re-reads legacy storage after rows unmount and remount when another tab updates the legacy map', () => {
        function RowProbe(props: { sessionId: string }) {
            const hasRetry = useHasUnconfirmedArchive('scope-1', props.sessionId)
            return <div data-testid={`remount-probe-${props.sessionId}`}>{hasRetry ? 'retry' : 'none'}</div>
        }

        const legacyKey = 'hapi.dissolve-unconfirmed.v1:scope-1'
        window.localStorage.setItem(legacyKey, JSON.stringify({ leader: ['member-a'] }))

        const firstMount = render(<RowProbe sessionId="member-b" />)
        expect(screen.getByTestId('remount-probe-member-b')).toHaveTextContent('none')
        firstMount.unmount()

        // Another tab replaces member-a with member-b in the legacy key while unsubscribed.
        window.localStorage.setItem(legacyKey, JSON.stringify({ leader: ['member-b'] }))

        render(<RowProbe sessionId="member-b" />)
        expect(screen.getByTestId('remount-probe-member-b')).toHaveTextContent('retry')
    })

    it('uses hub metadata.archiveCleanupUnconfirmed to retry archived-looking members and block premature leader dissolve without local storage state', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const hubUnconfirmedMember = makeSummary({
            id: 'member-a',
            active: false,
            metadata: {
                path: '/work/app',
                name: 'Member A',
                groupLeaderId: 'leader-1',
                lifecycleState: 'archived',
                archiveCleanupUnconfirmed: true
            }
        })
        const activeMember = makeSummary({
            id: 'member-b',
            metadata: { path: '/work/app', name: 'Member B', groupLeaderId: 'leader-1' }
        })

        // 1. Pre-leader check blocks stopping the leader when getSessions reports archiveCleanupUnconfirmed on a member.
        const firstArchive = vi.fn(async () => {})
        const firstView = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[activeMember]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: firstArchive,
                                getSessions: vi.fn(async () => ({
                                    sessions: [
                                        leader,
                                        hubUnconfirmedMember,
                                        { ...activeMember, active: false, metadata: { ...activeMember.metadata!, lifecycleState: 'archived' } }
                                    ]
                                })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(firstArchive).toHaveBeenCalledTimes(1))
        expect(firstArchive).toHaveBeenCalledWith('member-b', { expectedGroupLeaderId: 'leader-1' })
        expect(firstArchive).not.toHaveBeenCalledWith('leader-1', expect.anything())
        firstView.unmount()

        // 2. Subsequent dissolve includes the archived-looking hub-unconfirmed member, confirms cleanup,
        // and proceeds cleanly to archive the leader with zero localStorage writes.
        const retryCalls: Array<[string, { expectedGroupLeaderId?: string | null } | undefined]> = []
        const retryArchive = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null }) => {
            retryCalls.push([id, opts])
        })
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[hubUnconfirmedMember]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: retryArchive,
                                getSessions: vi.fn(async () => ({
                                    sessions: [
                                        leader,
                                        { ...hubUnconfirmedMember, metadata: { ...hubUnconfirmedMember.metadata!, archiveCleanupUnconfirmed: undefined } }
                                    ]
                                })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(retryCalls).toEqual([
            ['member-a', { expectedGroupLeaderId: 'leader-1' }],
            ['leader-1', { expectedGroupLeaderId: null }]
        ]))
        expect(window.localStorage.length).toBe(0)
    })
})
