import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { useDshModelsForSession } from './useDshModels'

function wrapper(queryClient: QueryClient) {
    return ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
}

/** Advance the fake clock past a poll interval and let the fetched answer
 *  reach the hook (react-query notifies on a zero-delay timer). */
async function tick(ms: number) {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
        await vi.advanceTimersByTimeAsync(10)
    })
}

describe('useDshModelsForSession', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('polls the catalog while a model switch is pending and stops once it lands', async () => {
        // A model pick is acknowledged at once but applied by the turn that
        // carries it. Until then the runner's answer still describes the
        // previous model (flagged `modelSwitchPending`); the refetch right
        // after the pick sees that flag, and the catalog must be fetched
        // again until the switch lands — otherwise the composer keeps the
        // previous model's effort levels.
        vi.useFakeTimers()
        let switched = false
        const getSessionDshModels = vi.fn(async () => ({
            success: true,
            availableModels: [{ modelId: 'flash' }, { modelId: 'pro' }],
            currentModelId: switched ? 'pro' : 'flash',
            effortOptions: switched ? [{ value: 'low' }] : [{ value: 'max' }],
            currentEffortId: switched ? 'low' : 'max',
            modelSwitchPending: !switched
        }))
        const api = { getSessionDshModels } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { result } = renderHook(
            () => useDshModelsForSession({ api, sessionId: 'session-1', enabled: true }),
            { wrapper: wrapper(queryClient) },
        )

        await tick(0)
        expect(result.current.modelSwitchPending).toBe(true)
        expect(result.current.currentModelId).toBe('flash')
        expect(getSessionDshModels).toHaveBeenCalledTimes(1)

        // The pending answer is live state: it is fetched again…
        await tick(5_000)
        expect(getSessionDshModels).toHaveBeenCalledTimes(2)
        expect(result.current.modelSwitchPending).toBe(true)

        // …until the switch lands, after which the new model's levels show
        // and polling stops.
        switched = true
        await tick(5_000)
        expect(getSessionDshModels).toHaveBeenCalledTimes(3)
        expect(result.current.modelSwitchPending).toBe(false)
        expect(result.current.currentModelId).toBe('pro')
        expect(result.current.effortOptions).toEqual([{ value: 'low' }])

        await tick(30_000)
        expect(getSessionDshModels).toHaveBeenCalledTimes(3)
    })

    it('does not poll a settled catalog', async () => {
        vi.useFakeTimers()
        const getSessionDshModels = vi.fn(async () => ({
            success: true,
            availableModels: [{ modelId: 'flash' }],
            currentModelId: 'flash',
            effortOptions: [],
            currentEffortId: null,
            modelSwitchPending: false
        }))
        const api = { getSessionDshModels } as unknown as ApiClient
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

        const { result } = renderHook(
            () => useDshModelsForSession({ api, sessionId: 'session-1', enabled: true }),
            { wrapper: wrapper(queryClient) },
        )

        await tick(0)
        expect(result.current.modelSwitchPending).toBe(false)
        await tick(30_000)
        expect(getSessionDshModels).toHaveBeenCalledTimes(1)
    })
})
