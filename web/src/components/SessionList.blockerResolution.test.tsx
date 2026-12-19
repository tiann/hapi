import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

describe('SessionList bulk dismiss skip reporting (#2967)', () => {
    it('keeps the dialog open and reports a skip when every frozen hint is gone at confirm', async () => {
        const acknowledgeSessionBlocked = vi.fn(async () => undefined)
        const api = {
            acknowledgeSessionBlocked,
            getFeatures: async () => ({
                githubPrAwareness: { enabled: true, source: 'file' },
                prChipDisplay: undefined
            })
        }
        const queryClient = new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
        })
        const onRefresh = vi.fn(async () => undefined)
        const hinted = hintedBlocked('stuck-one', '11111111-1111-4111-8111-111111111111')
        const view = render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[hinted]}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={onRefresh}
                            isLoading={false}
                            api={api as never}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTestId('blocked-resolved-hint-review'))
        expect(screen.getByTestId('bulk-dismiss-resolved-dialog')).toBeTruthy()

        view.rerender(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={[{ ...hinted, blockerResolutionHint: null }]}
                            selectedSessionId={null}
                            onSelect={vi.fn()}
                            onNewSession={vi.fn()}
                            onRefresh={onRefresh}
                            isLoading={false}
                            api={api as never}
                        />
                    </I18nProvider>
                </ToastProvider>
            </QueryClientProvider>
        )

        fireEvent.click(screen.getByTestId('bulk-dismiss-resolved-confirm'))
        await waitFor(() => {
            expect(screen.getByTestId('bulk-dismiss-resolved-dialog')).toBeTruthy()
        })
        expect(acknowledgeSessionBlocked).not.toHaveBeenCalled()
        expect(screen.getByRole('alert').textContent).toMatch(/skipped/i)
        expect(screen.getByRole('alert').textContent).not.toMatch(/still show as blocked/i)
    })
})
