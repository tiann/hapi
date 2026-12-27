import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import * as sessionActions from '@/hooks/mutations/useSessionActions'
import { SessionList } from './SessionList'

afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
})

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
        ...overrides,
    }
}

function renderList(
    sessions: SessionSummary[],
    api: Partial<ApiClient>,
    client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
) {
    return {
        client,
        ...render(
            <QueryClientProvider client={client}>
                <ToastProvider>
                    <I18nProvider>
                        <SessionList
                            sessions={sessions}
                            selectedSessionId={null}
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
        ),
    }
}

describe('session list mutation cache subscriptions', () => {
    it('subscribes at list level instead of per rendered session row', () => {
        const singleClient = new QueryClient()
        const singleSubscribe = vi.spyOn(singleClient.getMutationCache(), 'subscribe')
        const singleView = renderList([makeSession({ id: 's1' })], {}, singleClient)
        const singleCount = singleSubscribe.mock.calls.length
        singleView.unmount()

        const multiClient = new QueryClient()
        const multiSubscribe = vi.spyOn(multiClient.getMutationCache(), 'subscribe')
        renderList(
            [
                makeSession({ id: 's1', globalPinned: true }),
                makeSession({ id: 's2', pinned: true }),
                makeSession({ id: 's3' }),
                makeSession({ id: 's4' }),
                makeSession({ id: 's5' }),
            ],
            {},
            multiClient
        )

        expect(multiSubscribe.mock.calls.length).toBe(singleCount)
        expect(multiSubscribe.mock.calls.length).toBeLessThanOrEqual(2)
    })

    it('marks only the unpinning row pending without rerendering sibling rows, then clears on settle', async () => {
        let finishUnpin: () => void = () => {}
        const setSessionPinMode = vi.fn(() => new Promise<void>((resolve) => {
            finishUnpin = resolve
        }))
        const actions = vi.spyOn(sessionActions, 'useSessionActions')

        renderList(
            [
                makeSession({ id: 'target', pinned: true }),
                makeSession({ id: 'sibling', pinned: true }),
            ],
            { setSessionPinMode }
        )
        actions.mockClear()

        const targetRow = screen.getByText('Title target').closest<HTMLElement>('[data-session-row-id]')!
        const siblingRow = screen.getByText('Title sibling').closest<HTMLElement>('[data-session-row-id]')!

        fireEvent.click(within(targetRow).getByRole('button', { name: 'Unpin' }))
        await waitFor(() => expect(within(targetRow).getByRole('button', { name: 'Unpin' })).toBeDisabled())

        expect(targetRow).toHaveAttribute('data-quick-action-pending', '')
        expect(siblingRow).not.toHaveAttribute('data-quick-action-pending')
        expect(within(siblingRow).getByRole('button', { name: 'Unpin' })).not.toBeDisabled()
        expect(actions.mock.calls.some(([, id]) => id === 'sibling')).toBe(false)

        await act(async () => finishUnpin())
        await waitFor(() => expect(targetRow).not.toHaveAttribute('data-quick-action-pending'))
        expect(within(targetRow).getByRole('button', { name: 'Unpin' })).not.toBeDisabled()
        expect(actions.mock.calls.some(([, id]) => id === 'sibling')).toBe(false)
    })

    it('marks only the archiving row pending without rerendering sibling rows, then clears on settle', async () => {
        let finishArchive: () => void = () => {}
        const archiveSession = vi.fn(() => new Promise<void>((resolve) => {
            finishArchive = resolve
        }))
        const actions = vi.spyOn(sessionActions, 'useSessionActions')

        renderList(
            [
                makeSession({ id: 'target' }),
                makeSession({ id: 'sibling' }),
            ],
            { archiveSession }
        )
        actions.mockClear()

        const targetRow = screen.getByText('Title target').closest<HTMLElement>('[data-session-row-id]')!
        const siblingRow = screen.getByText('Title sibling').closest<HTMLElement>('[data-session-row-id]')!

        fireEvent.click(within(targetRow).getByRole('button', { name: 'Archive' }))
        await waitFor(() => expect(within(targetRow).getByRole('button', { name: 'Archive' })).toBeDisabled())

        expect(targetRow).toHaveAttribute('data-quick-action-pending', '')
        expect(siblingRow).not.toHaveAttribute('data-quick-action-pending')
        expect(within(siblingRow).getByRole('button', { name: 'Archive' })).not.toBeDisabled()
        expect(actions.mock.calls.some(([, id]) => id === 'sibling')).toBe(false)

        await act(async () => finishArchive())
        await waitFor(() => expect(targetRow).not.toHaveAttribute('data-quick-action-pending'))
        expect(within(targetRow).getByRole('button', { name: 'Archive' })).not.toBeDisabled()
        expect(actions.mock.calls.some(([, id]) => id === 'sibling')).toBe(false)
    })

    it('does not mark a row pending for non-unpin pin mutations or non-exact mutation keys', async () => {
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
        renderList([makeSession({ id: 'target', active: true })], {}, client)

        const targetRow = screen.getByText('Title target').closest<HTMLElement>('[data-session-row-id]')!
        let finishPin: () => void = () => {}
        let finishExtraArchive: () => void = () => {}
        const pinMutation = client.getMutationCache().build(client, {
            mutationKey: sessionActions.sessionPinMutationKey('target'),
            mutationFn: () => new Promise<void>((resolve) => {
                finishPin = resolve
            }),
        })
        const extraArchiveMutation = client.getMutationCache().build(client, {
            mutationKey: [...sessionActions.sessionArchiveMutationKey('target'), 'extra'],
            mutationFn: () => new Promise<void>((resolve) => {
                finishExtraArchive = resolve
            }),
        })

        const pendingPin = pinMutation.execute('project')
        const pendingExtraArchive = extraArchiveMutation.execute(undefined)
        await waitFor(() => {
            expect(pinMutation.state.status).toBe('pending')
            expect(extraArchiveMutation.state.status).toBe('pending')
        })

        expect(targetRow).not.toHaveAttribute('data-quick-action-pending')
        expect(within(targetRow).queryByRole('button', { name: 'Unpin' })).toBeNull()
        expect(within(targetRow).getByRole('button', { name: 'Archive' })).not.toBeDisabled()

        await act(async () => {
            finishPin()
            finishExtraArchive()
            await Promise.all([pendingPin, pendingExtraArchive])
        })
    })
})
