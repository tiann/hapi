import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { readMachinesWithLiveUpdates } from '@/lib/machineListRead'

const MACHINE_LIST_TIMEOUT_MS = 15_000

export type MachineListState = 'loading' | 'refreshing' | 'error' | 'stale' | 'ready'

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
        queryFn: async ({ signal }) => {
            if (!api) {
                throw new Error('API unavailable')
            }
            const request = new AbortController()
            const cancel = () => request.abort(signal.reason)
            if (signal.aborted) cancel()
            else signal.addEventListener('abort', cancel, { once: true })
            const timer = setTimeout(() => request.abort(new Error('Machine list request timed out')), MACHINE_LIST_TIMEOUT_MS)
            try {
                return await readMachinesWithLiveUpdates(client, () => api.getMachines(request.signal))
            } finally {
                clearTimeout(timer)
                signal.removeEventListener('abort', cancel)
            }
        },
        enabled: Boolean(api && enabled),
        retry: 1,
    })

    const listState: MachineListState = query.isRefetching && !query.isRefetchError ? 'refreshing'
        : query.fetchStatus !== 'idle' ? 'loading'
        : query.isLoadingError ? 'error'
        : query.failureCount > 0 ? 'stale'
        : 'ready'
    return {
        machines: query.data?.machines ?? [],
        isLoading: query.isLoading,
        listState,
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load machines' : null,
        refetch: query.refetch,
    }
}
