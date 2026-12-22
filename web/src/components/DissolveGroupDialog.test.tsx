import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { clearUnconfirmedArchive, DissolveGroupDialog, hasUnconfirmedArchive, useHasUnconfirmedArchive } from './DissolveGroupDialog'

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
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({})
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
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({
            'old-leader': ['member-flaky']
        })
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
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({})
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
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(staleArchive).toHaveBeenCalledTimes(1))
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({
            'old-leader': ['member-a']
        })

        // 2. While stale request is in flight, new tab dissolves heir and fails to confirm cleanup.
        const newArchiveFail = vi.fn(async () => {
            throw new Error('cleanup not confirmed')
        })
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
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        const archiveButtons = screen.getAllByRole('button', { name: 'Archive' })
        fireEvent.click(archiveButtons[archiveButtons.length - 1])
        await waitFor(() => expect(newArchiveFail).toHaveBeenCalledTimes(1))
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({
            'old-leader': ['member-a'],
            heir: ['member-a']
        })

        // 3. Old tab's request returns 409: only old-leader's bucket entry is removed; heir's retry stays intact.
        rejectStaleAttempt(new ApiError('Session group membership changed', 409, 'group-membership-changed'))
        await waitFor(() => {
            expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({
                heir: ['member-a']
            })
        })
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
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({})
    })

    it('preserves a sibling unconfirmed cleanup retry when two overlapping dissolves target the same leader and one returns 409', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        let rejectFirstAttempt!: (err: Error) => void
        const firstArchive = vi.fn(() => new Promise<void>((_, reject) => {
            rejectFirstAttempt = reject
        }))

        // 1. Tab 1 starts dissolving leader-1; its request is delayed in flight.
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
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(firstArchive).toHaveBeenCalledTimes(1))

        // 2. Tab 2 dissolves the SAME leader, reaches the hub first, and fails to confirm cleanup.
        const secondArchive = vi.fn(async () => {
            throw new Error('cleanup not confirmed')
        })
        const secondRender = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: secondArchive,
                                getSessions: vi.fn(async () => ({ sessions: [leader, member] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )
        const archiveButtons = screen.getAllByRole('button', { name: 'Archive' })
        fireEvent.click(archiveButtons[archiveButtons.length - 1])
        await waitFor(() => expect(secondArchive).toHaveBeenCalledTimes(1))

        // 3. Member detaches before Tab 1's delayed request arrives; Tab 1 gets 409 and removes only its own entry.
        rejectFirstAttempt(new ApiError('Session group membership changed', 409, 'group-membership-changed'))
        await waitFor(() => {
            expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({
                'leader-1': ['member-a']
            })
        })
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        firstRender.unmount()
        secondRender.unmount()

        // 4. Confirmed standalone retry clears the surviving entry cleanly.
        clearUnconfirmedArchive('scope-1', 'member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
        expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({})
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
})
