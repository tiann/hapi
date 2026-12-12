import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { ApiError, type ApiClient } from '@/api/client'
import type { HermesModelSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

export interface HermesModelsState {
    availableModels: HermesModelSummary[]
    currentModelId: string | null
    isLoading: boolean
    error: string | null
}

function isRetryable(error: Error): boolean {
    return !(error instanceof ApiError) || error.status >= 500
}

/** Live session catalog for the in-chat model switcher (reads the running Hermes ACP session). */
export function useHermesModelsForSession(args: {
    api: ApiClient | null
    sessionId?: string | null
    metadataVersion: number
    enabled?: boolean
}): HermesModelsState {
    const enabled = Boolean(args.enabled && args.api && args.sessionId)
    const lastProbeVersion = useRef(args.metadataVersion)
    const query = useQuery({
        queryKey: args.sessionId
            ? queryKeys.sessionHermesModels(args.sessionId)
            : ['session-hermes-models', 'unknown'] as const,
        queryFn: async () => {
            if (!args.api || !args.sessionId) throw new Error('Hermes session unavailable')
            lastProbeVersion.current = args.metadataVersion
            const catalog = await args.api.getSessionHermesModels(args.sessionId)
            if (!catalog.success) throw new Error(catalog.error ?? 'Failed to load Hermes models')
            return catalog
        },
        enabled,
        staleTime: 30_000,
        retry: (count, error) => count < 3 && isRetryable(error),
    })

    const { error, refetch } = query
    useEffect(() => {
        if (enabled && error && isRetryable(error) && lastProbeVersion.current !== args.metadataVersion) {
            void refetch()
        }
    }, [enabled, args.metadataVersion, error, refetch])

    return {
        availableModels: query.data?.availableModels ?? [],
        currentModelId: query.data?.currentModelId ?? null,
        isLoading: query.isLoading,
        error: error?.message ?? null,
    }
}
