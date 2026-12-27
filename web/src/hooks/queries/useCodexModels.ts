import { useQuery } from '@tanstack/react-query'
import { RPC_TARGET_MISSING_ERROR_CODE } from '@hapi/protocol/rpcMethods'
import { ApiError, type ApiClient } from '@/api/client'
import type { CodexModelSummary } from '@/types/api'
import type { DclPermissionModes } from '@/lib/dclPermissions'
import { queryKeys } from '@/lib/query-keys'

export function useCodexModels(args: {
    api: ApiClient | null
    flavor?: 'codex' | 'dcl'
    sessionId?: string | null
    machineId?: string | null
    preferSession?: boolean
    enabled?: boolean
}): {
    models: CodexModelSummary[]
    permissionModes?: DclPermissionModes
    isLoading: boolean
    error: string | null
} {
    const { api, machineId, sessionId } = args
    const isDcl = args.flavor === 'dcl'
    const enabled = Boolean(args.enabled && api && (sessionId || machineId))
    // The active DCL server can restrict its modes independently of the runner.
    const preferSession = Boolean(enabled && (isDcl || args.preferSession) && sessionId)

    const machineQuery = useQuery({
        queryKey: isDcl ? ['machine-dcl-models', machineId] : queryKeys.machineCodexModels(machineId ?? 'unknown'),
        queryFn: async () => {
            if (!api) {
                throw new Error('API unavailable')
            }
            if (machineId) {
                return isDcl ? await api.getMachineCodexModels(machineId, 'dcl') : await api.getMachineCodexModels(machineId)
            }
            throw new Error('Codex models target unavailable')
        },
        enabled: Boolean(enabled && machineId && !preferSession),
        staleTime: 30_000,
        retry: false,
    })

    // Legacy sessions use the shared machine catalog. A shared session uses
    // its live app-server; only missing RPC targets need the other route.
    const useLegacySessionFallback = Boolean(
        enabled
        && sessionId
        && !preferSession
        && (!machineId || (
            machineQuery.error instanceof ApiError
            && machineQuery.error.code === RPC_TARGET_MISSING_ERROR_CODE
        ))
    )
    const sessionQuery = useQuery({
        queryKey: isDcl ? ['session-dcl-models', sessionId] : queryKeys.sessionCodexModels(sessionId ?? 'unknown'),
        queryFn: async () => {
            if (!api || !sessionId) {
                throw new Error('API unavailable')
            }
            if (isDcl) return await api.getSessionCodexModels(sessionId, 'dcl')
            try {
                return await api.getSessionCodexModels(sessionId)
            } catch (error) {
                if (preferSession && machineId && error instanceof ApiError
                    && error.code === RPC_TARGET_MISSING_ERROR_CODE) {
                    return await api.getMachineCodexModels(machineId)
                }
                throw error
            }
        },
        enabled: Boolean(preferSession || useLegacySessionFallback),
        staleTime: 30_000,
        retry: false,
    })
    const query = preferSession || useLegacySessionFallback ? sessionQuery : machineQuery
    const failure = isDcl ? 'Failed to load DeepSeek Code models' : 'Failed to load Codex models'

    return {
        models: query.data?.models ?? [],
        permissionModes: isDcl ? (query.data?.success ? query.data.permissionModes : []) : undefined,
        isLoading: query.isLoading,
        error: query.data?.success === false
            ? (query.data.error ?? failure)
            : query.error instanceof Error
                ? query.error.message
                : query.error
                    ? failure
                    : null,
    }
}
