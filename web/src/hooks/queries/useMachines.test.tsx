import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { getAppSseResyncQueryKeys, resyncAppQuery } from '@/lib/sseResync'
import { useMachines } from './useMachines'

it('removes a machine whose offline event was missed during an SSE replay gap', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const cached = [{ id: 'mint', active: true }]
    client.setQueryData(queryKeys.machines, { machines: cached })
    const api = { getMachines: vi.fn().mockResolvedValue({ machines: [] }) } as unknown as ApiClient
    const { result } = renderHook(() => useMachines(api, true), {
        wrapper: ({ children }: PropsWithChildren) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
    })
    expect(result.current.machines).toEqual(cached)
    const keys = getAppSseResyncQueryKeys({ resumed: false }, false)
    await Promise.all(keys.map(queryKey => resyncAppQuery(client, queryKey)))
    await waitFor(() => expect(result.current.machines).toEqual([]))
})

it('replaces an uncached machine request that started before the first SSE handshake', async () => {
    const client = new QueryClient()
    const old = Promise.withResolvers<{ machines: { id: string; active: boolean }[] }>()
    const getMachines = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({ machines: [] })
    const api = { getMachines } as unknown as ApiClient
    const { result } = renderHook(() => useMachines(api, true), {
        wrapper: ({ children }: PropsWithChildren) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        )
    })
    expect(getMachines).toHaveBeenCalledTimes(1)
    const keys = getAppSseResyncQueryKeys({ resumed: false }, true)
    const resync = Promise.all(keys.map(queryKey => resyncAppQuery(client, queryKey)))
    await waitFor(() => expect(getMachines).toHaveBeenCalledTimes(2))
    await resync
    await waitFor(() => expect(result.current.listState).toBe('ready'))
    await act(async () => {
        old.resolve({ machines: [{ id: 'mint', active: true }] })
        await old.promise
    })
    expect(client.getQueryData(queryKeys.machines)).toEqual({ machines: [] })
    expect(result.current.machines).toEqual([])
    expect(getMachines).toHaveBeenCalledTimes(2)
})

it.each([false, true])('aborts each superseded HTTP request across repeated SSE gaps (cached=%s)', async cached => {
    const client = new QueryClient()
    if (cached) client.setQueryData(queryKeys.machines, { machines: [] })
    const api = new ApiClient('test')
    const aborted = vi.fn()
    const stalled = (_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
            aborted()
            reject(new DOMException('Aborted', 'AbortError'))
        }, { once: true })
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch')
        .mockImplementationOnce(stalled)
        .mockImplementationOnce(stalled)
        .mockResolvedValue(Response.json({ machines: [{ id: 'mint', active: true }] }))
    try {
        const { result } = renderHook(() => useMachines(api, true), {
            wrapper: ({ children }: PropsWithChildren) => (
                <QueryClientProvider client={client}>{children}</QueryClientProvider>
            )
        })
        const firstResync = resyncAppQuery(client, queryKeys.machines)
        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
        expect(aborted).toHaveBeenCalledTimes(1)
        await Promise.all([firstResync, resyncAppQuery(client, queryKeys.machines)])
        await waitFor(() => expect(result.current.listState).toBe('ready'))
        expect(aborted).toHaveBeenCalledTimes(2)
        expect(fetchMock).toHaveBeenCalledTimes(3)
        expect(result.current.machines.map(machine => machine.id)).toEqual(['mint'])
    } finally {
        fetchMock.mockRestore()
    }
})

it.each([{ cached: undefined }, { cached: [] }, { cached: [{ id: 'mint', active: true }] }])(
    'reports an initial load failure only without a cached machine list (%j)',
    async ({ cached }) => {
        const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
        if (cached !== undefined) client.setQueryData(queryKeys.machines, { machines: cached })
        const api = { getMachines: vi.fn().mockRejectedValue(new Error('Unavailable')) } as unknown as ApiClient
        const { result } = renderHook(() => useMachines(api, true), {
            wrapper: ({ children }: PropsWithChildren) => (
                <QueryClientProvider client={client}>{children}</QueryClientProvider>
            )
        })
        await waitFor(() => expect(result.current.error).toBe('Unavailable'))
        expect(result.current.listState).toBe(cached === undefined ? 'error' : 'stale')
        expect(result.current.machines).toEqual(cached ?? [])
    }
)
