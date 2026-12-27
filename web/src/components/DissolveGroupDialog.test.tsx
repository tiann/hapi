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
    reconcileConfirmedArchiveCleanups,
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

        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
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
        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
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
        // New leader must retry the unconfirmed member with cleanupOnly before archiving itself.
        expect(archiveCalls).toEqual([
            ['member-flaky', { expectedGroupLeaderId: 'heir', cleanupOnly: true }],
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

        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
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
            ['member-legacy', { expectedGroupLeaderId: 'heir', cleanupOnly: true }],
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
        const retryCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const retryArchive = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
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
            ['member-a', { expectedGroupLeaderId: 'heir', cleanupOnly: true }],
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
        const archiveSession = vi.fn((id: string) => {
            if (id !== 'member-a') return Promise.resolve()
            return new Promise<void>((resolve) => {
                finishArchive = resolve
            })
        })
        const onClose = vi.fn()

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
                            onClose={onClose}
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
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
        expect(screen.getByTestId('probe-member-a')).toHaveTextContent('none')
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
        const archiveSession = vi.fn((id: string) => {
            if (id !== 'member-a') return Promise.resolve()
            return new Promise<void>((resolve) => {
                finishDelayedArchive = resolve
            })
        })
        const onViewClose = vi.fn()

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
                            onClose={onViewClose}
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
        await waitFor(() => expect(onViewClose).toHaveBeenCalledTimes(1))
        expect(JSON.parse(window.localStorage.getItem(legacyKey) ?? '{}')).toEqual({})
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
        const retryCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const retryArchive = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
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
            ['member-a', { expectedGroupLeaderId: 'leader-1', cleanupOnly: true }],
            ['leader-1', { expectedGroupLeaderId: null }]
        ]))
        expect(window.localStorage.length).toBe(0)
    })

    it('sends cleanupOnly for an archived member retry and aborts before archiving the leader on 409 session-reopened', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const cleanupMember = makeSummary({
            id: 'member-reopened',
            active: false,
            metadata: {
                path: '/work/app',
                name: 'Reopened member',
                groupLeaderId: 'leader-1',
                lifecycleState: 'archived',
                archiveCleanupUnconfirmed: true
            }
        })
        const activeMember = makeSummary({
            id: 'member-live',
            metadata: { path: '/work/app', name: 'Live member', groupLeaderId: 'leader-1' }
        })

        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const archiveSession = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
            archiveCalls.push([id, opts])
            if (id === 'member-reopened') {
                throw new ApiError('Session is active; cleanup retry aborted', 409, 'session-reopened')
            }
        })
        const getSessions = vi.fn(async () => ({ sessions: [leader, cleanupMember, activeMember] }))
        const onClose = vi.fn()

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[cleanupMember, activeMember]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession,
                                getSessions,
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={onClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
        expect(archiveCalls).toEqual([
            ['member-reopened', { expectedGroupLeaderId: 'leader-1', cleanupOnly: true }],
            ['member-live', { expectedGroupLeaderId: 'leader-1' }]
        ])
        // Leader must not be archived and reopened member must not keep a failed local retry.
        expect(getSessions).not.toHaveBeenCalled()
        expect(hasUnconfirmedArchive('scope-1', 'member-reopened')).toBe(false)
        expect(hasUnconfirmedArchive('scope-1', 'member-live')).toBe(false)
    })

    it('never stops an archived cleanup-only leader reopened while members archive (both pre-check and 409 session-reopened)', async () => {
        const archivedLeader = makeSummary({
            id: 'leader-1',
            active: false,
            metadata: {
                path: '/work/app',
                name: 'Leader',
                lifecycleState: 'archived',
                archiveCleanupUnconfirmed: true
            }
        })
        const reopenedLeader = makeSummary({
            id: 'leader-1',
            active: true,
            metadata: { path: '/work/app', name: 'Leader', lifecycleState: 'running' }
        })
        const activeMember = makeSummary({
            id: 'member-1',
            metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'leader-1' }
        })
        const archivedMember = makeSummary({
            id: 'member-1',
            active: false,
            metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'leader-1', lifecycleState: 'archived' }
        })

        // 1. Pre-leader getSessions already sees the leader reopened -> skips leader archive completely.
        const firstCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const firstClose = vi.fn()
        const firstView = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={archivedLeader}
                            members={[activeMember]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: vi.fn(async (id, opts) => { firstCalls.push([id, opts]) }),
                                getSessions: vi.fn(async () => ({ sessions: [reopenedLeader, archivedMember] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={firstClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(firstClose).toHaveBeenCalledTimes(1))
        expect(firstCalls).toEqual([['member-1', { expectedGroupLeaderId: 'leader-1' }]])
        firstView.unmount()

        // 2. Reopen races after getSessions -> leader request sends cleanupOnly: true and handles 409 session-reopened.
        const secondCalls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const secondClose = vi.fn()
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={archivedLeader}
                            members={[activeMember]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: vi.fn(async (id, opts) => {
                                    secondCalls.push([id, opts])
                                    if (id === 'leader-1') {
                                        throw new ApiError('Session is active; cleanup retry aborted', 409, 'session-reopened')
                                    }
                                }),
                                getSessions: vi.fn(async () => ({ sessions: [archivedLeader, archivedMember] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={secondClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(secondClose).toHaveBeenCalledTimes(1))
        expect(secondCalls).toEqual([
            ['member-1', { expectedGroupLeaderId: 'leader-1' }],
            ['leader-1', { expectedGroupLeaderId: null, cleanupOnly: true }]
        ])
        expect(hasUnconfirmedArchive('scope-1', 'leader-1')).toBe(false)
    })

    it('freezes cleanupOnly targets when the dialog opens even if SSE reopens the leader before confirmation', async () => {
        const archivedLeader = makeSummary({
            id: 'leader-1',
            active: false,
            metadata: {
                path: '/work/app',
                name: 'Leader',
                lifecycleState: 'archived',
                archiveCleanupUnconfirmed: true
            }
        })
        const reopenedLeader = makeSummary({
            id: 'leader-1',
            active: true,
            metadata: { path: '/work/app', name: 'Leader', lifecycleState: 'running' }
        })
        const archivedMember = makeSummary({
            id: 'member-1',
            active: false,
            metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'leader-1', lifecycleState: 'archived' }
        })

        const calls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const onClose = vi.fn()
        const queryClient = new QueryClient()
        const api = {
            archiveSession: vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
                calls.push([id, opts])
                throw new ApiError('Session is active; cleanup retry aborted', 409, 'session-reopened')
            }),
            getSessions: vi.fn(async () => ({ sessions: [archivedLeader, archivedMember] })),
            getReadStateScope: () => 'scope-1'
        } as unknown as ApiClient

        const view = render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={archivedLeader}
                            members={[archivedMember]}
                            leaderTitle="Leader"
                            api={api}
                            onClose={onClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        // SSE reopens the leader while the confirmation dialog is still open.
        view.rerender(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={reopenedLeader}
                            members={[archivedMember]}
                            leaderTitle="Leader"
                            api={api}
                            onClose={onClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
        expect(calls).toEqual([['leader-1', { expectedGroupLeaderId: null, cleanupOnly: true }]])
    })

    it('updates impact warnings from latest summaries while keeping confirmed target cleanupOnly flags frozen', async () => {
        const archivedLeader = makeSummary({
            id: 'leader-1',
            active: false,
            metadata: {
                path: '/work/app',
                name: 'Leader',
                lifecycleState: 'archived',
                archiveCleanupUnconfirmed: true
            }
        })
        const idleMember = makeSummary({
            id: 'member-1',
            active: true,
            thinking: false,
            pendingRequestsCount: 0,
            metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'leader-1' }
        })
        const waitingMember = makeSummary({
            id: 'member-1',
            active: true,
            thinking: false,
            pendingRequestsCount: 1,
            metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'leader-1' }
        })
        const reopenedLeader = makeSummary({
            id: 'leader-1',
            active: true,
            metadata: { path: '/work/app', name: 'Leader', lifecycleState: 'running' }
        })

        const queryClient = new QueryClient()
        const calls: Array<[string, { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean } | undefined]> = []
        const onClose = vi.fn()
        const api = {
            archiveSession: vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
                calls.push([id, opts])
                if (id === 'leader-1') {
                    throw new ApiError('Session is active; cleanup retry aborted', 409, 'session-reopened')
                }
            }),
            getSessions: vi.fn(async () => ({
                sessions: [archivedLeader, { ...waitingMember, active: false, metadata: { ...waitingMember.metadata!, lifecycleState: 'archived' } }]
            })),
            getReadStateScope: () => 'scope-1'
        } as unknown as ApiClient

        const view = render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={archivedLeader}
                            members={[idleMember]}
                            leaderTitle="Leader"
                            api={api}
                            onClose={onClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        expect(screen.queryByText(/waiting for your answer/i)).toBeNull()

        // While the dialog stays open, the member starts waiting for approval and the leader reopens.
        view.rerender(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={reopenedLeader}
                            members={[waitingMember]}
                            leaderTitle="Leader"
                            api={api}
                            onClose={onClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        expect(screen.getByText(/1 waiting for your answer/i)).toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
        expect(calls).toEqual([
            ['member-1', { expectedGroupLeaderId: 'leader-1' }],
            ['leader-1', { expectedGroupLeaderId: null, cleanupOnly: true }]
        ])
    })

    it('reconciles settled local retries when another tab confirms cleanup while preserving in-flight requests and later attempts', async () => {
        const leader = makeSummary({ id: 'leader-1', metadataVersion: 1 })
        const memberV1 = makeSummary({
            id: 'member-a',
            metadataVersion: 1,
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        // 1. Tab A fails dissolve on member-a at metadataVersion 1.
        const onFailClose = vi.fn()
        const failView = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[memberV1]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: vi.fn(async () => { throw new Error('Runner unavailable') }),
                                getSessions: vi.fn(async () => ({ sessions: [leader, memberV1] })),
                                getReadStateScope: () => 'scope-reconcile'
                            } as unknown as ApiClient}
                            onClose={onFailClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(onFailClose).toHaveBeenCalledTimes(1))
        expect(hasUnconfirmedArchive('scope-reconcile', 'member-a')).toBe(true)
        failView.unmount()

        // 2. Tab B completes cleanup; hub publishes archived + archiveCleanupConfirmed at metadataVersion 3.
        const confirmedV3 = makeSummary({
            id: 'member-a',
            active: false,
            metadataVersion: 3,
            metadata: {
                path: '/work/app',
                name: 'Member A',
                groupLeaderId: 'leader-1',
                lifecycleState: 'archived',
                archiveCleanupConfirmed: true
            }
        })
        reconcileConfirmedArchiveCleanups('scope-reconcile', [leader, confirmedV3])
        expect(hasUnconfirmedArchive('scope-reconcile', 'member-a')).toBe(false)

        // 3. In-place reopen advances to metadataVersion 4; a newer dissolve attempt stays in flight.
        const reopenedV4 = makeSummary({
            id: 'member-a',
            active: true,
            metadataVersion: 4,
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1', lifecycleState: 'running' }
        })
        let rejectLaterAttempt!: (error: Error) => void
        const laterArchive = vi.fn(() => new Promise<void>((_, reject) => {
            rejectLaterAttempt = reject
        }))
        const onLaterClose = vi.fn()
        const laterView = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[reopenedV4]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: laterArchive,
                                getSessions: vi.fn(async () => ({ sessions: [leader, reopenedV4] })),
                                getReadStateScope: () => 'scope-reconcile'
                            } as unknown as ApiClient}
                            onClose={onLaterClose}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(laterArchive).toHaveBeenCalledTimes(1))

        // While the newer attempt is in flight, an earlier confirmed snapshot must NOT clear it.
        reconcileConfirmedArchiveCleanups('scope-reconcile', [leader, confirmedV3])
        expect(hasUnconfirmedArchive('scope-reconcile', 'member-a')).toBe(true)

        // Once the newer attempt fails at baseMetadataVersion 4, the stale v3 confirmation still must NOT clear it.
        rejectLaterAttempt(new Error('Runner unavailable again'))
        await waitFor(() => expect(onLaterClose).toHaveBeenCalledTimes(1))
        reconcileConfirmedArchiveCleanups('scope-reconcile', [leader, confirmedV3])
        expect(hasUnconfirmedArchive('scope-reconcile', 'member-a')).toBe(true)

        // A confirmation from the newer archive (metadataVersion 6) clears it cleanly.
        const confirmedV6 = { ...confirmedV3, metadataVersion: 6 }
        reconcileConfirmedArchiveCleanups('scope-reconcile', [leader, confirmedV6])
        expect(hasUnconfirmedArchive('scope-reconcile', 'member-a')).toBe(false)
        laterView.unmount()
    })
})
