import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { DshModelSummary, DshReasoningEffortOption } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'

/** How often a session catalog that reports a pending model switch is
 *  re-fetched. The switch is applied by the turn that carries it, so the
 *  window is short and bounded; the kimi effort options poll the same way. */
const PENDING_SWITCH_POLL_MS = 5_000

export interface DshModelsState {
    availableModels: DshModelSummary[]
    currentModelId: string | null
    /** Session-scoped only: the live `reasoning_effort` config option of the
     * session's CURRENT model; the composer prefers these over its static
     * presets. Undefined while the catalog is loading or failed; `[]` once
     * it says the current model has no thought levels. */
    effortOptions?: DshReasoningEffortOption[]
    /** The level the session currently runs with. */
    currentEffortId: string | null
    /** Session-scoped only: a model pick is acknowledged at once but applied
     * by the next turn; while it waits, `currentModelId`/`effortOptions`/
     * `currentEffortId` still describe the PREVIOUS model. The catalog is
     * polled until this clears. */
    modelSwitchPending: boolean
    isLoading: boolean
    error: string | null
}

/** Machine-scoped DSH catalog for the new-session form (spawns a probe agent briefly). */
export function useDshModelsForMachine(args: {
    api: ApiClient | null
    machineId?: string | null
    enabled?: boolean
}): DshModelsState {
    const enabled = Boolean(args.enabled && args.api && args.machineId)
    const query = useQuery({
        queryKey: args.machineId
            ? queryKeys.machineDshModels(args.machineId)
            : ['machine-dsh-models', 'unknown'] as const,
        queryFn: async () => {
            if (!args.api || !args.machineId) throw new Error('DSH models target unavailable')
            return await args.api.getMachineDshModels(args.machineId)
        },
        enabled,
        staleTime: 60_000,
        retry: false,
    })

    return {
        availableModels: query.data?.availableModels ?? [],
        currentModelId: query.data?.currentModelId ?? null,
        effortOptions: query.data?.effortOptions,
        currentEffortId: query.data?.currentEffortId ?? null,
        modelSwitchPending: query.data?.modelSwitchPending === true,
        isLoading: query.isLoading,
        error: query.data?.success === false
            ? (query.data.error ?? 'Failed to load DSH models')
            : query.error instanceof Error ? query.error.message : null,
    }
}

/** Live session catalog for the in-chat model switcher (reads the running agent's config options). */
export function useDshModelsForSession(args: {
    api: ApiClient | null
    sessionId?: string | null
    enabled?: boolean
}): DshModelsState {
    const enabled = Boolean(args.enabled && args.api && args.sessionId)
    const query = useQuery({
        queryKey: args.sessionId
            ? queryKeys.sessionDshModels(args.sessionId)
            : ['session-dsh-models', 'unknown'] as const,
        queryFn: async () => {
            if (!args.api || !args.sessionId) throw new Error('DSH session unavailable')
            return await args.api.getSessionDshModels(args.sessionId)
        },
        enabled,
        staleTime: 30_000,
        retry: false,
        // A model pick is applied by the turn that carries it: until then the
        // runner's answer describes the previous model (flagged pending). The
        // refetch issued right after the pick sees that flag; poll until the
        // switch lands so the composer ends up on the new model's levels.
        refetchInterval: (state) => state.state.data?.modelSwitchPending === true ? PENDING_SWITCH_POLL_MS : false,
    })

    return {
        availableModels: query.data?.availableModels ?? [],
        currentModelId: query.data?.currentModelId ?? null,
        effortOptions: query.data?.effortOptions,
        currentEffortId: query.data?.currentEffortId ?? null,
        modelSwitchPending: query.data?.modelSwitchPending === true,
        isLoading: query.isLoading,
        error: query.data?.success === false
            ? (query.data.error ?? 'Failed to load DSH models')
            : query.error instanceof Error ? query.error.message : null,
    }
}
