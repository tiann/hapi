import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { useMachines } from './useMachines'

it.each([{ cached: undefined }, { cached: [] }, { cached: [{ id: 'mint', active: true }] }])(
    'reports an initial load failure only without a cached machine list (%j)',
    async ({ cached }) => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        if (cached !== undefined) client.setQueryData(queryKeys.machines, { machines: cached })
        const api = { getMachines: vi.fn().mockRejectedValue(new Error('Unavailable')) } as unknown as ApiClient
        const { result } = renderHook(() => useMachines(api, true), {
            wrapper: ({ children }: PropsWithChildren) => (
                <QueryClientProvider client={client}>{children}</QueryClientProvider>
            )
        })
        await waitFor(() => expect(result.current.error).toBe('Unavailable'))
        expect(result.current.isLoadingError).toBe(cached === undefined)
        expect(result.current.machines).toEqual(cached ?? [])
    }
)
