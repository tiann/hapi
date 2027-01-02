import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { CursorModelSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

export function useCursorModelsForMachine(args: {
    api: ApiClient | null
    machineId?: string | null
    /** Selected workspace (New Session's target directory) -- optional: this must still work with none, falling back to the runner's own directory. */
    cwd?: string | null
    enabled?: boolean
}): {
    availableModels: CursorModelSummary[]
    cliModelSkus: CursorModelSummary[]
    currentModelId: string | null
    isLoading: boolean
    error: string | null
    refetch: () => void
} {
    const { api, machineId, cwd } = args
    const enabled = Boolean(args.enabled && api && machineId)

    const query = useQuery({
        queryKey: machineId
            ? [...queryKeys.machineCursorModels(machineId), cwd ?? null]
            : ['machine-cursor-models', 'unknown', cwd ?? null] as const,
        queryFn: async () => {
            if (!api) {
                throw new Error('API unavailable')
            }
            if (!machineId) {
                throw new Error('Cursor models target unavailable')
            }
            return await api.getMachineCursorModels(machineId, cwd)
        },
        enabled,
        staleTime: 60_000,
        retry: false,
    })

    return {
        availableModels: query.data?.availableModels ?? [],
        cliModelSkus: query.data?.cliModelSkus ?? [],
        currentModelId: query.data?.currentModelId ?? null,
        isLoading: query.isLoading,
        error: query.data?.success === false
            ? (query.data.error ?? 'Failed to load Cursor models')
            : query.error instanceof Error
                ? query.error.message
                : query.error
                    ? 'Failed to load Cursor models'
                    : null,
        refetch: () => {
            void query.refetch()
        }
    }
}
