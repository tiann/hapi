import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { ApiClient, WRITE_REQUEST_TIMEOUT_MS, type ApiClient as ApiClientType } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { useCancelQueuedMessage } from './useCancelQueuedMessage'

const storeMocks = vi.hoisted(() => ({
    appendOptimisticMessage: vi.fn(),
    removeOptimisticMessage: vi.fn(),
    markMessagesConsumed: vi.fn(),
    markMessagesRequeued: vi.fn(),
}))

vi.mock('@/lib/message-window-store', () => ({
    appendOptimisticMessage: storeMocks.appendOptimisticMessage,
    removeOptimisticMessage: storeMocks.removeOptimisticMessage,
    markMessagesConsumed: storeMocks.markMessagesConsumed,
    markMessagesRequeued: storeMocks.markMessagesRequeued,
}))

vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({
        haptic: { notification: vi.fn() },
    }),
}))

function createWrapper() {
    const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
    })
    return function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

function makeSnapshot(overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: 'server-message-id',
        localId: 'local-1',
        createdAt: 1000,
        seq: 1,
        invokedAt: null,
        status: 'queued',
        content: {
            role: 'user',
            content: { type: 'text', text: 'Queued request' },
        },
        ...overrides,
    } as unknown as DecryptedMessage
}

describe('useCancelQueuedMessage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('restores an indeterminate held row when cancel returns busy for a normal queued message', async () => {
        const api = {
            cancelMessage: vi.fn().mockResolvedValue({ status: 'busy', localId: 'local-1' }),
            getQueuedState: vi.fn().mockResolvedValue({ invokedLocalMessages: [], queuedLocalIds: ['local-1'] }),
        } as unknown as ApiClientType
        const snapshot = makeSnapshot()

        const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })

        await act(async () => {
            await result.current.mutateAsync({
                sessionId: 'session-1',
                messageId: 'server-message-id',
                localId: 'local-1',
                snapshot,
            })
        })

        expect(storeMocks.removeOptimisticMessage).toHaveBeenCalledWith('session-1', 'local-1')
        expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledWith('session-1', {
            ...snapshot,
            deliveryState: 'indeterminate',
        })
    })

    it('force-dismisses an already-indeterminate row when cancel returns busy (#1839)', async () => {
        const api = {
            cancelMessage: vi.fn().mockResolvedValue({ status: 'busy', localId: 'local-1' }),
            getQueuedState: vi.fn().mockResolvedValue({
                invokedLocalMessages: [],
                queuedLocalIds: [],
                indeterminateLocalIds: ['local-1'],
            }),
        } as unknown as ApiClientType
        const snapshot = makeSnapshot({ deliveryState: 'indeterminate' })

        const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })

        await act(async () => {
            await result.current.mutateAsync({
                sessionId: 'session-1',
                messageId: 'server-message-id',
                localId: 'local-1',
                snapshot,
            })
        })

        expect(storeMocks.removeOptimisticMessage).toHaveBeenCalledWith('session-1', 'local-1')
        expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledWith('session-1', expect.objectContaining({
            deliveryState: 'indeterminate',
            queueDismissed: true,
        }))
        expect(storeMocks.markMessagesConsumed).not.toHaveBeenCalled()
    })

    it('upgrades force-dismiss busy to invoked when getQueuedState reports consumed', async () => {
        const api = {
            cancelMessage: vi.fn().mockResolvedValue({ status: 'busy', localId: 'local-1' }),
            getQueuedState: vi.fn().mockResolvedValue({
                invokedLocalMessages: [{ localId: 'local-1', invokedAt: 42 }],
                queuedLocalIds: [],
            }),
        } as unknown as ApiClientType
        const snapshot = makeSnapshot({ deliveryState: 'indeterminate' })

        const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })

        let cancelResult: unknown
        await act(async () => {
            cancelResult = await result.current.mutateAsync({
                sessionId: 'session-1',
                messageId: 'server-message-id',
                localId: 'local-1',
                snapshot,
            })
        })

        expect(cancelResult).toEqual({
            status: 'invoked',
            message: expect.objectContaining({
                id: 'server-message-id',
                localId: 'local-1',
                invokedAt: 42,
            }),
        })
        await waitFor(() => {
            expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledWith('session-1', expect.objectContaining({
                id: 'server-message-id',
                localId: 'local-1',
                status: 'sent',
                invokedAt: 42,
            }))
        })
        // Hidden hold restored before getQueuedState, then sent after synthetic invoked.
        expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledWith('session-1', expect.objectContaining({
            deliveryState: 'indeterminate',
            queueDismissed: true,
        }))
        expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledTimes(2)
    })

    it('clears force-dismiss when getQueuedState reports the row is back in FIFO', async () => {
        const api = {
            cancelMessage: vi.fn().mockResolvedValue({ status: 'busy', localId: 'local-1' }),
            getQueuedState: vi.fn().mockResolvedValue({
                invokedLocalMessages: [],
                queuedLocalIds: ['local-1'],
            }),
        } as unknown as ApiClientType
        const snapshot = makeSnapshot({ deliveryState: 'indeterminate' })

        const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })

        let cancelResult: unknown
        await act(async () => {
            cancelResult = await result.current.mutateAsync({
                sessionId: 'session-1',
                messageId: 'server-message-id',
                localId: 'local-1',
                snapshot,
            })
        })

        expect(cancelResult).toEqual({ status: 'busy', localId: 'local-1' })
        expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledWith('session-1', expect.objectContaining({
            queueDismissed: true,
        }))
        expect(storeMocks.markMessagesRequeued).toHaveBeenCalledWith('session-1', ['local-1'])
    })

    it('puts the row back, thirty seconds in, when the hub never answers the cancel, and says it stopped waiting', async () => {
        vi.useFakeTimers()
        const originalFetch = globalThis.fetch
        try {
            const line = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
            }))
            globalThis.fetch = line as unknown as typeof globalThis.fetch
            // The client itself, not a stand-in: the wait for the answer is its own.
            const api = new ApiClient('test-token')
            const { result } = renderHook(() => useCancelQueuedMessage(api), { wrapper: createWrapper() })
            const snapshot = makeSnapshot()
            let outcome: { status: string; reason?: unknown } | undefined
            let cancel!: Promise<void>
            act(() => {
                cancel = result.current.mutateAsync({ sessionId: 'session-1', messageId: 'server-message-id', localId: 'local-1', snapshot })
                    .then(() => { outcome = { status: 'answered' } }, (reason: unknown) => { outcome = { status: 'rejected', reason } })
            })
            await act(async () => { await vi.advanceTimersByTimeAsync(0) })
            // The row is gone from the bar at once, before the hub has said anything.
            expect(storeMocks.removeOptimisticMessage).toHaveBeenCalledWith('session-1', 'local-1')
            expect(storeMocks.appendOptimisticMessage).not.toHaveBeenCalled()
            expect(line.mock.calls[0]?.[0]).toBe('/api/sessions/session-1/messages/server-message-id')
            expect(line.mock.calls[0]?.[1]).toMatchObject({ method: 'DELETE' })

            await act(async () => { await vi.advanceTimersByTimeAsync(WRITE_REQUEST_TIMEOUT_MS - 1) })
            expect(outcome).toBeUndefined()
            expect(storeMocks.appendOptimisticMessage).not.toHaveBeenCalled()

            // A cancel held for longer than the wait (thirty-five seconds on the line) is given up at thirty.
            await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
            await cancel
            expect(outcome).toMatchObject({ status: 'rejected', reason: { name: 'ApiTimeoutError', timedOut: true, method: 'DELETE' } })
            expect(storeMocks.appendOptimisticMessage).toHaveBeenCalledWith('session-1', snapshot)
        } finally {
            globalThis.fetch = originalFetch
            vi.useRealTimers()
        }
    })
})

