import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

// A group member's menu can leave the group or take it over.

afterEach(() => cleanup())
beforeEach(() => window.localStorage.clear())

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: true, thinking: false, activeAt: 0, updatedAt: Date.now(),
        metadata: { path: '/work/app', name: `Title ${overrides.id}` },
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0, todoProgress: null,
        pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [], backgroundTaskCount: 0,
        futureScheduledMessageCount: 0, nextScheduledAt: null, model: null, effort: null,
        attachedJob: null, attachedJobUpdatedAt: 0,
        ...overrides
    } as SessionSummary
}

function renderList(sessions: SessionSummary[], api: Partial<ApiClient>) {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList sessions={sessions} selectedSessionId={null} onSelect={vi.fn()}
                        onNewSession={vi.fn()} onRefresh={vi.fn()} isLoading={false} renderHeader={false}
                        api={api as ApiClient} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

function openMenu(id: string) {
    const button = document.querySelector(`[data-session-row-id="${id}"] button.session-list-item`)
    if (!button) throw new Error(`row ${id} not rendered`)
    fireEvent.contextMenu(button)
}

describe('group member actions', () => {
    it('sends leave and lead for a member', async () => {
        const setSessionGroup = vi.fn(async () => {})
        // Its leader is not listed, so the member shows as an ordinary row.
        renderList([makeSession({ id: 'member', metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'old-lead' } })], { setSessionGroup })

        openMenu('member')
        fireEvent.click(screen.getByRole('menuitem', { name: 'Make group leader' }))
        await waitFor(() => expect(setSessionGroup).toHaveBeenCalledWith('member', 'lead', { expectedGroupLeaderId: 'old-lead' }))

        openMenu('member')
        fireEvent.click(screen.getByRole('menuitem', { name: 'Leave group' }))
        await waitFor(() => expect(setSessionGroup).toHaveBeenCalledWith('member', 'leave', { expectedGroupLeaderId: 'old-lead' }))
    })

    it('offers nothing to a session outside any group', () => {
        renderList([makeSession({ id: 'loner' })], { setSessionGroup: vi.fn() })

        openMenu('loner')
        expect(screen.queryByRole('menuitem', { name: 'Leave group' })).toBeNull()
        expect(screen.queryByRole('menuitem', { name: 'Make group leader' })).toBeNull()
    })

    it('keeps an archive cleanup retry on an archived-looking member after it leaves its group and clears it on success', async () => {
        // Pending cleanup retry recorded under the former leader before the member left.
        window.localStorage.setItem(
            'hapi.dissolve-unconfirmed.v1:scope-1',
            JSON.stringify({ 'old-lead': ['member'] })
        )
        const archiveSession = vi.fn(async () => {})
        const setSessionGroup = vi.fn(async () => {})
        const detachedArchived = makeSession({
            id: 'member',
            active: false,
            metadata: { path: '/work/app', name: 'Detached member', lifecycleState: 'archived' }
        })
        renderList([detachedArchived], {
            setSessionGroup,
            archiveSession,
            getReadStateScope: () => 'scope-1'
        })

        // Standalone archived folder starts folded; expand it to access the detached row.
        fireEvent.click(screen.getByTitle('/work/app'))
        openMenu('member')
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

        await waitFor(() => expect(archiveSession).toHaveBeenCalledWith('member', { expectedGroupLeaderId: null, cleanupOnly: true }))
        await waitFor(() => {
            expect(JSON.parse(window.localStorage.getItem('hapi.dissolve-unconfirmed.v1:scope-1') ?? '{}')).toEqual({})
        })

        // Once cleanup is confirmed, Archive is no longer shown on the archived standalone row.
        openMenu('member')
        expect(screen.queryByRole('menuitem', { name: 'Archive' })).toBeNull()
    })

    it('binds a standalone cleanup retry to the archived row expected membership and cleanupOnly guard so merged or reopened targets stay running', async () => {
        const queryClient = new QueryClient()
        const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
        const survivorArchived = vi.fn()
        const archiveSession = vi.fn(async (sessionId: string, options?: { expectedGroupLeaderId?: string | null; cleanupOnly?: boolean }) => {
            // Simulate hub rejecting merged redirects and in-place reopens when guarded,
            // while an unguarded archive would have archived the active target.
            if (sessionId === 'merged-archived') {
                if (options?.expectedGroupLeaderId !== undefined && options?.cleanupOnly === true) {
                    throw new ApiError('Session is active; cleanup retry aborted', 409, 'session-reopened')
                }
                survivorArchived('active-target')
            }
        })
        const mergedArchived = makeSession({
            id: 'merged-archived',
            active: false,
            metadata: {
                path: '/work/app',
                name: 'Merged archived',
                lifecycleState: 'archived',
                archiveCleanupUnconfirmed: true
            }
        })
        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[mergedArchived]}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={{
                                archiveSession,
                                getReadStateScope: () => 'scope-1'
                            } as unknown as ApiClient}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('/work/app'))
        openMenu('merged-archived')
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))

        await waitFor(() => {
            expect(archiveSession).toHaveBeenCalledWith('merged-archived', {
                expectedGroupLeaderId: null,
                cleanupOnly: true
            })
        })
        expect(survivorArchived).not.toHaveBeenCalled()
        await waitFor(() => {
            expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sessions'] })
        })
    })

    it('invalidates the session list query when regrouping fails with a stale membership conflict', async () => {
        const queryClient = new QueryClient()
        const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
        const setSessionGroup = vi.fn(async () => {
            throw new Error('Session group membership changed')
        })
        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[makeSession({ id: 'member', metadata: { path: '/work/app', name: 'Member', groupLeaderId: 'old-lead' } })]}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={{ setSessionGroup } as unknown as ApiClient}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        openMenu('member')
        fireEvent.click(screen.getByRole('menuitem', { name: 'Make group leader' }))

        await waitFor(() => expect(setSessionGroup).toHaveBeenCalledWith('member', 'lead', { expectedGroupLeaderId: 'old-lead' }))
        await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sessions'] }))
    })

    it('keeps cleanupOnly and expectedGroupLeaderId captured when Archive confirmation stays open across an in-place reopen', async () => {
        const queryClient = new QueryClient()
        const archiveSession = vi.fn(async () => {
            throw new ApiError('Session is active; cleanup retry aborted', 409, 'session-reopened')
        })
        const api = {
            archiveSession,
            getReadStateScope: () => 'scope-1'
        } as unknown as ApiClient
        const archivedCleanup = makeSession({
            id: 'cleanup-row',
            active: false,
            metadata: {
                path: '/work/app',
                name: 'Cleanup row',
                lifecycleState: 'archived',
                groupLeaderId: 'leader-1',
                archiveCleanupUnconfirmed: true
            }
        })
        const reopenedLive = makeSession({
            id: 'cleanup-row',
            active: true,
            metadata: {
                path: '/work/app',
                name: 'Cleanup row',
                lifecycleState: 'running',
                groupLeaderId: 'leader-1'
            }
        })

        const view = render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[archivedCleanup]}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTitle('/work/app'))
        openMenu('cleanup-row')
        fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))
        expect(screen.getByRole('dialog')).toBeInTheDocument()

        // SSE reopens the row in place while the confirmation dialog remains open.
        view.rerender(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[reopenedLive]}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={vi.fn()}
                            isLoading={false}
                            renderHeader={false}
                            api={api}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
        await waitFor(() => {
            expect(archiveSession).toHaveBeenCalledWith('cleanup-row', {
                expectedGroupLeaderId: 'leader-1',
                cleanupOnly: true
            })
        })
    })
})
