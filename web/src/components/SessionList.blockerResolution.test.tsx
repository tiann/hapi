import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

vi.mock('@/hooks/queries/useFeatures', () => ({
    useFeatures: () => ({
        features: {
            githubPrAwareness: { enabled: true, source: 'file' },
            prChipDisplay: undefined
        },
        isLoading: false,
        error: null
    })
}))

afterEach(() => {
    cleanup()
    localStorage.removeItem('hapi-session-preview-limit')
    localStorage.removeItem('hapi-pin-in-progress-sessions')
    localStorage.removeItem('hapi-session-list-status')
    localStorage.removeItem('hapi-session-list-machine-filter')
})

function hintedBlocked(id: string, hintId: string): SessionSummary {
    return {
        id,
        active: false,
        thinking: false,
        activeAt: 0,
        updatedAt: Date.now(),
        metadata: { path: '/home/ubuntu', name: id, flavor: 'claude' },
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
        lastNotify: { status: 'blocked', at: 1000, note: 'waiting on acme/app#1' },
        blockerResolutionHint: {
            at: 2000,
            reason: 'auto-resolved:acme/app#1: appears resolved',
            observedAt: 1000,
            observedKey: 'notify:1000',
            observedStatus: 'blocked',
            observedNote: 'waiting on acme/app#1',
            id: hintId,
            reopenable: false
        }
    }
}

function renderList(sessions: SessionSummary[]) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>
                    <SessionList
                        sessions={sessions}
                        selectedSessionId={null}
                        onSelect={vi.fn()}
                        onNewSession={vi.fn()}
                        onRefresh={vi.fn(async () => undefined)}
                        isLoading={false}
                        api={{
                            getFeatures: async () => ({
                                githubPrAwareness: { enabled: true, source: 'file' },
                                prChipDisplay: undefined
                            })
                        } as never}
                    />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

describe('SessionList resolution hint is display-only (#2967)', () => {
    it('shows the chip and Blocked-section count without offering bulk dismiss', () => {
        renderList([hintedBlocked('stuck-one', '11111111-1111-4111-8111-111111111111')])

        expect(screen.getByTestId('session-resolved-hint-chip')).toBeTruthy()
        const banner = screen.getByTestId('blocked-resolved-hint-banner')
        expect(banner.textContent).toMatch(/appear/i)
        expect(banner.textContent).not.toMatch(/dismiss/i)
        expect(screen.queryByTestId('blocked-resolved-hint-review')).toBeNull()
        expect(screen.queryByTestId('bulk-dismiss-resolved-dialog')).toBeNull()
    })
})
