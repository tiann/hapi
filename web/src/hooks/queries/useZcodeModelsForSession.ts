import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { ZcodeModelSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

export function useZcodeModelsForSession(args: {
    api: ApiClient | null
    sessionId?: string | null
    enabled?: boolean
}): {
    availableModels: ZcodeModelSummary[]
    currentModelId: string | null
    currentMode: string | null
    effortOptions: Array<{ value: string; label: string }>
    isLoading: boolean
    error: string | null
} {
    const enabled = Boolean(args.enabled && args.api && args.sessionId)
    const query = useQuery({
        queryKey: args.sessionId
            ? queryKeys.sessionZcodeModels(args.sessionId)
            : ['session-zcode-models', 'unknown'] as const,
        queryFn: async () => {
            if (!args.api || !args.sessionId) throw new Error('ZCode session unavailable')
            return await args.api.getSessionZcodeModels(args.sessionId)
        },
        enabled,
        staleTime: 30_000,
        retry: false,
    })

    return {
        availableModels: query.data?.availableModels ?? [],
        currentModelId: query.data?.currentModelId ?? null,
        currentMode: query.data?.currentMode ?? null,
        effortOptions: (query.data?.thoughtLevel?.options ?? []).map((o) => ({
            value: o.value,
            label: o.label ?? o.value,
        })),
        isLoading: query.isLoading,
        error: query.data?.success === false
            ? (query.data.error ?? 'Failed to load ZCode models')
            : query.error instanceof Error ? query.error.message : null,
    }
}