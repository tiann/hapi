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
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)
        const staleAttemptKeys = Object.keys(window.localStorage)
        expect(staleAttemptKeys).toHaveLength(1)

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
        expect(window.localStorage.length).toBe(2)

        // 3. Old tab's request returns 409: only old tab's attempt key is removed; heir's retry stays intact.
        rejectStaleAttempt(new ApiError('Session group membership changed', 409, 'group-membership-changed'))
        await waitFor(() => expect(window.localStorage.length).toBe(1))
        expect(window.localStorage.getItem(staleAttemptKeys[0]!)).toBeNull()
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)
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

    it('preserves a sibling unconfirmed cleanup retry across concurrent tabs without shared key overwrites', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        // Simulate two independent tabs starting concurrently without reading each
        // other's retry map first: each writes its own unique attempt key.
        const getItemSpy = vi.spyOn(Storage.prototype, 'getItem')
        let rejectFirstAttempt!: (err: Error) => void
        const firstArchive = vi.fn(() => new Promise<void>((_, reject) => {
            rejectFirstAttempt = reject
        }))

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

        // Independent tab B writes its own attempt key before tab A writes,
        // and tab B's archive leaves Runner cleanup unconfirmed.
        const tabBKey = 'hapi.dissolve-unconfirmed.v1:scope-1:attempt:tab-b-attempt'
        window.localStorage.setItem(tabBKey, 'member-a')
        getItemSpy.mockClear()

        // Tab A starts dissolving the same leader; recording its attempt must not
        // rely on read-modify-write of any shared key and must preserve tab B's key.
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(firstArchive).toHaveBeenCalledTimes(1))
        expect(window.localStorage.getItem(tabBKey)).toBe('member-a')
        expect(window.localStorage.length).toBe(2)

        // Member detaches before Tab A's delayed request arrives; Tab A gets 409
        // and deletes only its own attempt key, keeping Tab B's retry intact.
        rejectFirstAttempt(new ApiError('Session group membership changed', 409, 'group-membership-changed'))
        await waitFor(() => expect(window.localStorage.length).toBe(1))
        expect(window.localStorage.getItem(tabBKey)).toBe('member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        firstRender.unmount()
        getItemSpy.mockRestore()

        // Confirmed standalone retry clears Tab B's surviving attempt key cleanly.
        await clearUnconfirmedArchive('scope-1', 'member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
        expect(window.localStorage.length).toBe(0)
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

        // Pre-existing retry key from before the delayed archive started.
        const olderKey = 'hapi.dissolve-unconfirmed.v1:scope-1:attempt:older-attempt'
        window.localStorage.setItem(olderKey, 'member-a')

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

        // While Tab 1's HTTP response is delayed, Tab 2 reopens member-a in place and
        // later leaves a new unconfirmed cleanup attempt key for the reopened process.
        const reopenedAttemptKey = 'hapi.dissolve-unconfirmed.v1:scope-1:attempt:reopened-attempt'
        window.localStorage.setItem(reopenedAttemptKey, 'member-a')

        // Tab 1's delayed success arrives: clears olderKey and its own key, NOT reopenedAttemptKey.
        finishDelayedArchive()
        await waitFor(() => expect(window.localStorage.getItem(olderKey)).toBeNull())
        expect(window.localStorage.getItem(reopenedAttemptKey)).toBe('member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        view.unmount()

        // Standalone archive snapshot clearing also preserves keys recorded after capture.
        const standaloneSnapshot = await captureUnconfirmedArchiveSnapshot('scope-1', 'member-a')
        const evenLaterKey = 'hapi.dissolve-unconfirmed.v1:scope-1:attempt:even-later'
        window.localStorage.setItem(evenLaterKey, 'member-a')
        await clearCapturedUnconfirmedArchive(standaloneSnapshot)
        expect(window.localStorage.getItem(reopenedAttemptKey)).toBeNull()
        expect(window.localStorage.getItem(evenLaterKey)).toBe('member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)
    })

    it('re-reads storage after rows unmount and remount even when another tab replaces a retry key with the same key count', () => {
        function RowProbe(props: { sessionId: string }) {
            const hasRetry = useHasUnconfirmedArchive('scope-1', props.sessionId)
            return <div data-testid={`remount-probe-${props.sessionId}`}>{hasRetry ? 'retry' : 'none'}</div>
        }

        const oldKey = 'hapi.dissolve-unconfirmed.v1:scope-1:attempt:old-peer'
        window.localStorage.setItem(oldKey, 'member-a')

        // Mount row for member-b while member-a has the only retry key (localStorage.length === 1).
        const firstMount = render(<RowProbe sessionId="member-b" />)
        expect(screen.getByTestId('remount-probe-member-b')).toHaveTextContent('none')
        firstMount.unmount()

        // While no rows are subscribed, another tab removes member-a's key and adds member-b's key
        // (same key count === 1 and same legacyRaw === null).
        window.localStorage.removeItem(oldKey)
        window.localStorage.setItem('hapi.dissolve-unconfirmed.v1:scope-1:attempt:new-peer', 'member-b')

        render(<RowProbe sessionId="member-b" />)
        expect(screen.getByTestId('remount-probe-member-b')).toHaveTextContent('retry')
    })

    it('preserves a pending dissolve failure retry when a standalone archive overtakes it before an in-place reopen', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        let failDissolve!: (error: Error) => void
        const dissolveArchive = vi.fn(() => new Promise<void>((_resolve, reject) => {
            failDissolve = reject
        }))

        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: dissolveArchive,
                                getSessions: vi.fn(async () => ({ sessions: [leader, member] })),
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                            onClose={vi.fn()}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        // 1. Dissolve starts and records its in-flight attempt key before reaching the hub.
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(dissolveArchive).toHaveBeenCalledTimes(1))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        // 2a. Same-tab standalone archive overtakes and finishes first: snapshot skips live in-flight attempt.
        const sameTabSnapshot = await captureUnconfirmedArchiveSnapshot('scope-1', 'member-a')
        await clearCapturedUnconfirmedArchive(sameTabSnapshot)
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        // 2b. Even if a second tab's standalone archive cleared the old key in localStorage
        // before an in-place reopen, the delayed dissolve's failure writes a fresh retry key.
        window.localStorage.clear()
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)

        // 3. Reopened member fails cleanup when the delayed dissolve finally arrives at the hub.
        failDissolve(new Error('Runner cleanup unconfirmed'))
        await waitFor(() => expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true))

        // 4. Subsequent confirmed standalone archive clears the failed retry cleanly.
        await clearUnconfirmedArchive('scope-1', 'member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
    })

    it('preserves a live same-tab pending dissolve across reload and retires an abandoned crashed HTTP tab pending key after a confirmed retry so the leader can dissolve', async () => {
        const leader = makeSummary({ id: 'leader-1' })
        const member = makeSummary({
            id: 'member-a',
            metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
        })

        // 1. Simulate Tab A crashing mid-dissolve on plain HTTP (no Web Locks, no pagehide):
        // an abandoned `:pending:` key remains in shared localStorage while the member looks archived.
        const crashedHttpPendingKey = 'hapi.dissolve-unconfirmed.v1:scope-1:pending:crashed-http-tab'
        window.localStorage.setItem(
            crashedHttpPendingKey,
            JSON.stringify({ sessionId: 'member-a', updatedAt: Date.now(), lockOwned: false })
        )
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        // 2. A fresh dissolve retry confirms the member's archive on the hub, retires the
        // crashed HTTP tab's abandoned pending key, and dissolves the leader cleanly.
        const archiveCalls: Array<[string, { expectedGroupLeaderId?: string | null } | undefined]> = []
        const retryArchive = vi.fn(async (id: string, opts?: { expectedGroupLeaderId?: string | null }) => {
            archiveCalls.push([id, opts])
        })
        const retryRender = render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[{ ...member, active: false, metadata: { ...member.metadata!, lifecycleState: 'archived' } }]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: retryArchive,
                                getSessions: vi.fn(async () => ({
                                    sessions: [
                                        leader,
                                        { ...member, active: false, metadata: { ...member.metadata!, lifecycleState: 'archived' } }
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
        await waitFor(() => expect(archiveCalls).toEqual([
            ['member-a', { expectedGroupLeaderId: 'leader-1' }],
            ['leader-1', { expectedGroupLeaderId: null }]
        ]))
        expect(window.localStorage.getItem(crashedHttpPendingKey)).toBeNull()
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
        retryRender.unmount()

        // 3. Same-tab live pending attempt is skipped by an overtaking archive and promoted
        // to `:attempt:` on `pagehide` so a reload keeps retry visibility.
        const pendingDissolve = vi.fn(() => new Promise<void>(() => {}))
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ToastProvider>
                    <I18nProvider>
                        <DissolveGroupDialog
                            leader={leader}
                            members={[member]}
                            leaderTitle="Leader"
                            api={{
                                archiveSession: pendingDissolve,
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
        await waitFor(() => expect(pendingDissolve).toHaveBeenCalledTimes(1))

        // Overtaking standalone archive does not clear the live same-tab `:pending:` key.
        await clearCapturedUnconfirmedArchive(await captureUnconfirmedArchiveSnapshot('scope-1', 'member-a'))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        // Tab reloads before the delayed dissolve response arrives.
        window.dispatchEvent(new Event('pagehide'))
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

        // After reload, a confirmed retry captures the promoted `:attempt:` key and clears it cleanly.
        await clearUnconfirmedArchive('scope-1', 'member-a')
        expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
    })

    it('preserves another tab pending retry when its heartbeat renews before cleanup runs, and blocks leader dissolve when the hub marks archiveCleanupUnconfirmed', async () => {
        vi.useFakeTimers()
        try {
            const leader = makeSummary({ id: 'leader-1' })
            const member = makeSummary({
                id: 'member-a',
                metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
            })
            let finishMemberDissolve!: () => void
            let finishLeaderDissolve!: () => void
            const dissolveArchive = vi.fn((sessionId: string) => new Promise<void>((resolve) => {
                if (sessionId === 'member-a') finishMemberDissolve = resolve
                else finishLeaderDissolve = resolve
            }))

            const firstView = render(
                <QueryClientProvider client={new QueryClient()}>
                    <ToastProvider>
                        <I18nProvider>
                            <DissolveGroupDialog
                                leader={leader}
                                members={[member]}
                                leaderTitle="Leader"
                                api={{
                                    archiveSession: dissolveArchive,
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
            await vi.advanceTimersByTimeAsync(0)
            expect(dissolveArchive).toHaveBeenCalledTimes(1)

            // Capture another tab's HTTP pending key before its next heartbeat fires.
            const liveKey = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i))
                .find((k): k is string => Boolean(k?.includes(':pending:')))
            expect(liveKey).toBeDefined()
            const crossTabKey = 'hapi.dissolve-unconfirmed.v1:scope-1:pending:other-tab-live'
            const initialRaw = window.localStorage.getItem(liveKey!)!
            window.localStorage.setItem(crossTabKey, initialRaw)

            const tabBSnapshot = await captureUnconfirmedArchiveSnapshot('scope-1', 'member-a')
            expect(tabBSnapshot.pendingKeys).toHaveLength(1)

            // Tab A heartbeats while Tab B's archive is in flight -> Tab B's cleanup preserves it.
            await vi.advanceTimersByTimeAsync(30_000)
            window.localStorage.setItem(crossTabKey, window.localStorage.getItem(liveKey!)!)
            await clearCapturedUnconfirmedArchive(tabBSnapshot)
            expect(window.localStorage.getItem(crossTabKey)).not.toBeNull()
            expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

            // Clean up first dissolve.
            window.localStorage.removeItem(crossTabKey)
            finishMemberDissolve()
            await vi.advanceTimersByTimeAsync(0)
            finishLeaderDissolve()
            await vi.advanceTimersByTimeAsync(0)
            firstView.unmount()

            // Even if a suspended HTTP tab's local pending key was cleared earlier, a delayed
            // archive leaving `metadata.archiveCleanupUnconfirmed === true` on the hub still
            // prevents another dissolve from skipping the member and stopping the leader.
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
            const secondArchive = vi.fn(async () => {})
            render(
                <QueryClientProvider client={new QueryClient()}>
                    <ToastProvider>
                        <I18nProvider>
                            <DissolveGroupDialog
                                leader={leader}
                                members={[makeSummary({
                                    id: 'member-b',
                                    metadata: { path: '/work/app', name: 'Member B', groupLeaderId: 'leader-1' }
                                })]}
                                leaderTitle="Leader"
                                api={{
                                    archiveSession: secondArchive,
                                    getSessions: vi.fn(async () => ({
                                        sessions: [
                                            leader,
                                            hubUnconfirmedMember,
                                            { ...member, id: 'member-b', active: false }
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
            await vi.advanceTimersByTimeAsync(0)
            expect(secondArchive).toHaveBeenCalledTimes(1)
            expect(secondArchive).toHaveBeenCalledWith('member-b', { expectedGroupLeaderId: 'leader-1' })
            expect(secondArchive).not.toHaveBeenCalledWith('leader-1', expect.anything())
        } finally {
            vi.useRealTimers()
        }
    })

    it('keeps a lock-owned pending retry protected across a long freeze until the lock is released', async () => {
        const heldLocks = new Set<string>()
        const mockLocks = {
            request: vi.fn(async (
                name: string,
                optionsOrCallback: LockOptions | ((lock: Lock | null) => unknown),
                maybeCallback?: (lock: Lock | null) => unknown
            ) => {
                const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
                const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
                if (heldLocks.has(name)) {
                    if (options.ifAvailable) return await callback(null)
                    throw new Error(`Unexpected blocking lock request for ${name}`)
                }
                heldLocks.add(name)
                try {
                    return await callback({ name, mode: 'exclusive' } as Lock)
                } finally {
                    heldLocks.delete(name)
                }
            })
        }
        const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
        Object.defineProperty(navigator, 'locks', { value: mockLocks, configurable: true })

        try {
            const key = 'hapi.dissolve-unconfirmed.v1:scope-1:pending:tab-a-locked'
            const t0 = 1_000_000
            window.localStorage.setItem(key, JSON.stringify({
                sessionId: 'member-a',
                updatedAt: t0,
                lockOwned: true
            }))
            // Tab A still holds its Web Lock even after being frozen for 15 minutes with no heartbeat.
            heldLocks.add(key)

            const whileHeld = await captureUnconfirmedArchiveSnapshot('scope-1', 'member-a')
            expect(whileHeld.pendingKeys).toEqual([])
            await clearCapturedUnconfirmedArchive(whileHeld)
            expect(window.localStorage.getItem(key)).not.toBeNull()

            // Even a snapshot captured before lock re-acquisition cannot clear while the lock is held.
            await clearCapturedUnconfirmedArchive({
                scope: 'scope-1',
                sessionId: 'member-a',
                attemptKeys: [],
                pendingKeys: [{ key, updatedAt: t0, lockOwned: true }],
                unsavedAttemptIds: [],
                hadLegacyEntry: false
            })
            expect(window.localStorage.getItem(key)).not.toBeNull()

            // Once Tab A crashes and the browser releases the Web Lock, Tab B verifies abandonment and clears it.
            heldLocks.delete(key)
            const afterCrash = await captureUnconfirmedArchiveSnapshot('scope-1', 'member-a')
            expect(afterCrash.pendingKeys).toHaveLength(1)
            await clearCapturedUnconfirmedArchive(afterCrash)
            expect(window.localStorage.getItem(key)).toBeNull()
            expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
        } finally {
            if (originalLocks) {
                Object.defineProperty(navigator, 'locks', originalLocks)
            } else {
                Reflect.deleteProperty(navigator, 'locks')
            }
        }
    })

    it('removes a heartbeat-persisted pending key on archive success even when the initial storage write failed', async () => {
        vi.useFakeTimers()
        try {
            const leader = makeSummary({ id: 'leader-1' })
            const member = makeSummary({
                id: 'member-a',
                metadata: { path: '/work/app', name: 'Member A', groupLeaderId: 'leader-1' }
            })
            let finishMemberArchive!: () => void
            let finishLeaderArchive!: () => void
            const archiveSession = vi.fn((sessionId: string) => new Promise<void>((resolve) => {
                if (sessionId === 'member-a') finishMemberArchive = resolve
                else finishLeaderArchive = resolve
            }))

            let quotaFull = true
            const origSetItem = Storage.prototype.setItem
            const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
                if (quotaFull && k.includes(':pending:')) {
                    throw new DOMException('QuotaExceededError', 'QuotaExceededError')
                }
                origSetItem.call(this, k, v)
            })

            try {
                render(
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

                // Initial pending write hits quota -> falls back to in-memory tracking.
                fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
                await vi.advanceTimersByTimeAsync(0)
                expect(archiveSession).toHaveBeenCalledWith('member-a', { expectedGroupLeaderId: 'leader-1' })
                expect(window.localStorage.length).toBe(0)
                expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(true)

                // Space frees up while archive is in flight -> heartbeat persists the `:pending:` key.
                quotaFull = false
                await vi.advanceTimersByTimeAsync(30_000)
                expect(window.localStorage.length).toBe(1)

                // Member archive succeeds -> clears BOTH in-memory fallback and the heartbeat-written `:pending:` key,
                // allowing the dissolve to proceed cleanly to archiving the leader.
                finishMemberArchive()
                await vi.advanceTimersByTimeAsync(0)
                expect(hasUnconfirmedArchive('scope-1', 'member-a')).toBe(false)
                expect(archiveSession).toHaveBeenCalledWith('leader-1', { expectedGroupLeaderId: null })

                finishLeaderArchive()
                await vi.advanceTimersByTimeAsync(0)
                expect(hasUnconfirmedArchive('scope-1', 'leader-1')).toBe(false)
                expect(window.localStorage.length).toBe(0)
            } finally {
                setItemSpy.mockRestore()
            }
        } finally {
            vi.useRealTimers()
        }
    })
})
