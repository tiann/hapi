import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { readMachinesWithLiveUpdates } from '@/lib/machineListRead'

export type MachineListState = 'loading' | 'error' | 'stale' | 'ready'

export function useMachines(api: ApiClient | null, enabled: boolean): {
    machines: Machine[]
    isLoading: boolean
    listState: MachineListState
    error: string | null
    refetch: () => Promise<unknown>
} {
    const client = useQueryClient()
    const query = useQuery({
        queryKey: queryKeys.machines,
        queryFn: async () => {
            if (!api) {
                throw new Error('API unavailable')
            }
            return readMachinesWithLiveUpdates(client, () => api.getMachines())
        },
        enabled: Boolean(api && enabled),
        retry: 1,
    })

    const initialLoad = query.isPending && query.fetchStatus !== 'idle'
    const refreshFailed = query.fetchStatus === 'idle' && query.failureCount > 0
    return {
        machines: query.data?.machines ?? [],
        isLoading: query.isLoading,
        listState: initialLoad ? 'loading' : query.isLoadingError ? 'error' : refreshFailed ? 'stale' : 'ready',
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load machines' : null,
        refetch: query.refetch,
    }
}
