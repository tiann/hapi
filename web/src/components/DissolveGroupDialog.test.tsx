import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { DissolveGroupDialog } from './DissolveGroupDialog'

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
        const rawUnconfirmed = window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1')
        expect(JSON.parse(rawUnconfirmed ?? '{}')).toEqual({})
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
})
