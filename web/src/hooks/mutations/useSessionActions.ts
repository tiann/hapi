import { useCallback } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { CodexCollaborationMode, CopilotAgentMode, MuseaiOperatingMode, PermissionMode, SessionResponse, SessionsResponse } from '@/types/api'
import { ReopenSessionResponseSchema, type ReopenSessionResponse } from '@hapi/protocol/apiTypes'
import { useOptionalRemoveToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { clearMessageWindow } from '@/lib/message-window-store'
import { clearCodexQuestionReceipts } from '@/components/ToolCard/CodexQuestionSubmission'
import { isKnownFlavor } from '@hapi/protocol'

export const sessionModelMutationKey = (sessionId: string) => ['session-model', sessionId] as const
export const sessionArchiveMutationKey = (sessionId: string | null) => ['session-archive', sessionId] as const
export const sessionReopenMutationPrefix = ['session-reopen'] as const
export const sessionReopenMutationKey = (sessionId: string | null) => [...sessionReopenMutationPrefix, sessionId] as const
export const sessionPinMutationKey = (sessionId: string | null) => ['session-pin', sessionId] as const

export const archiveToastId = (sessionId: string) => `archive:${sessionId}`
type ReopenHandoff = (targetId: string) => void | Promise<void>

export function useSessionActions(
    api: ApiClient | null,
    sessionId: string | null,
    agentFlavor?: string | null,
    codexCollaborationModeSupported?: boolean
): {
    abortSession: () => Promise<void>
    isAborting: boolean
    archiveSession: () => Promise<void>
    reopenSession: (handoff?: ReopenHandoff) => Promise<ReopenSessionResponse | undefined>
    switchSession: () => Promise<void>
    setPermissionMode: (mode: PermissionMode) => Promise<void>
    setCollaborationMode: (mode: CodexCollaborationMode) => Promise<void>
    setCopilotAgentMode: (mode: CopilotAgentMode) => Promise<void>
    setMuseaiMode: (mode: MuseaiOperatingMode) => Promise<void>
    setModel: (model: { provider: string; modelId: string } | string | null, options?: { effort: string | null }) => Promise<void>
    setModelReasoningEffort: (modelReasoningEffort: string | null) => Promise<void>
    setEffort: (effort: string | null) => Promise<void>
    setServiceTier: (serviceTier: string | null) => Promise<void>
    renameSession: (name: string | undefined, titleLocked?: boolean) => Promise<void>
    setExternalRefs: (refs: import('@/types/api').ExternalRef[]) => Promise<void>
    upsertExternalRef: (ref: import('@/types/api').ExternalRef) => Promise<void>
    removePrimaryExternalRef: () => Promise<void>
    suggestSessionTitle: () => Promise<string>
    updateSessionSummary: (text: string, titleLocked?: boolean) => Promise<void>
    /**
     * Resolves once the hub accepts the change, without waiting for the list.
     * `pinnedAfterRefresh` settles when the sessions refetch it starts is over
     * and tells whether the list still shows the session pinned. It never
     * rejects; after a failed refetch it reports the list as it was.
     */
    setPinMode: (mode: 'none' | 'project' | 'global') => Promise<{ pinnedAfterRefresh: Promise<boolean> }>
    /** #1717: dismiss blocked chrome with a required rationale. */
    acknowledgeBlocked: (input: { reason: string; observed?: { at: number; key: string } }) => Promise<void>
    deleteSession: () => Promise<void>
    isPending: boolean
} {
    const queryClient = useQueryClient()
    const removeToast = useOptionalRemoveToast()

    const markSessionActiveInCache = (targetSessionId: string) => {
        // 中文注释：恢复/重开接口成功后，session-alive SSE 可能已经先到或稍后才到。
        // 这里先乐观更新详情和侧边栏摘要，避免 UI 在下一次 SSE/REST 前仍显示离线。
        queryClient.setQueryData<SessionResponse | undefined>(queryKeys.session(targetSessionId), (previous) => {
            if (!previous?.session) return previous
            return {
                ...previous,
                session: {
                    ...previous.session,
                    active: true,
                    activeAt: Math.max(previous.session.activeAt ?? 0, Date.now())
                }
            }
        })
        queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
            if (!previous) return previous
            let changed = false
            const sessions = previous.sessions.map((summary) => {
                if (summary.id !== targetSessionId) return summary
                changed = true
                return {
                    ...summary,
                    active: true,
                    activeAt: Math.max(summary.activeAt ?? 0, Date.now())
                }
            })
            return changed ? { ...previous, sessions } : previous
        })
    }

    const invalidateSession = async () => {
        if (!sessionId) return
        await queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
    }

    const refreshPinnedState = async (): Promise<boolean> => {
        await invalidateSession()
        // Another refetch (e.g. from SSE) can replace the one started above.
        // React Query follows only the first replacement, so wait out the rest.
        // A removed query keeps `fetching` with a settled promise: stop there.
        const query = queryClient.getQueryCache().find<SessionsResponse>({ queryKey: queryKeys.sessions })
        let awaited: Promise<unknown> | undefined
        while (query?.state.fetchStatus === 'fetching' && query.promise && query.promise !== awaited) {
            awaited = query.promise
            await awaited.catch(() => {})
        }
        const summary = query?.state.data?.sessions.find((session) => session.id === sessionId)
        return Boolean(summary?.pinned || summary?.globalPinned)
    }

    const invalidateCursorModels = async () => {
        if (!sessionId || agentFlavor !== 'cursor') return
        await queryClient.invalidateQueries({ queryKey: queryKeys.sessionCursorModels(sessionId) })
        await queryClient.invalidateQueries({ queryKey: ['machine-cursor-models'] })
    }

    const abortMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.abortSession(sessionId)
        },
        onSuccess: () => void invalidateSession(),
    })

    const archiveMutation = useMutation({
        mutationKey: sessionArchiveMutationKey(sessionId),
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.archiveSession(sessionId)
        },
        onSuccess: () => void invalidateSession(),
    })

    const reopenMutation = useMutation<ReopenSessionResponse, Error, ReopenHandoff | undefined>({
        mutationKey: sessionReopenMutationKey(sessionId),
        networkMode: 'always',
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            const result = ReopenSessionResponseSchema.safeParse(await api.reopenSession(sessionId))
            if (!result.success || !result.data.sessionId.trim()) {
                throw new TypeError('Unable to confirm the reopened session')
            }
            return result.data
        },
        onSuccess: (result, handoff) => {
            if (sessionId) removeToast?.(archiveToastId(sessionId))
            void (async () => {
                // When reopen merges into a different id, the source detail may
                // already be gone. Invalidating it while still on the source
                // route races with draft handoff and flashes "Session unavailable".
                if (result.sessionId === sessionId) {
                    await invalidateSession()
                } else {
                    await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                }
                markSessionActiveInCache(result.sessionId)
            })()
            // Keep the shared mutation pending until the replacement owns the draft.
            if (result.sessionId !== sessionId) return handoff?.(result.sessionId)
        },
    })

    const switchMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.switchSession(sessionId)
        },
        onSuccess: () => void invalidateSession(),
    })

    const permissionMutation = useMutation({
        mutationFn: async (mode: PermissionMode) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (isKnownFlavor(agentFlavor) && !isPermissionModeAllowedForFlavor(mode, agentFlavor)) {
                throw new Error('Invalid permission mode for session flavor')
            }
            await api.setPermissionMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    const collaborationMutation = useMutation({
        mutationFn: async (mode: CodexCollaborationMode) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'codex') {
                throw new Error('Collaboration mode is only supported for Codex sessions')
            }
            if (!codexCollaborationModeSupported) {
                throw new Error('Collaboration mode is only supported for remote Codex sessions')
            }
            await api.setCollaborationMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    const copilotAgentModeMutation = useMutation({
        mutationFn: async (mode: CopilotAgentMode) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'copilot') {
                throw new Error('Agent mode is only supported for Copilot sessions')
            }
            await api.setCopilotAgentMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    const museaiModeMutation = useMutation({
        mutationFn: async (mode: MuseaiOperatingMode) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'museai') {
                throw new Error('Muse.ai mode is only supported for Muse.ai sessions')
            }
            await api.setMuseaiMode(sessionId, mode)
        },
        onSuccess: () => void invalidateSession(),
    })

    const modelMutation = useMutation({
        mutationKey: sessionModelMutationKey(sessionId ?? ''),
        mutationFn: async (args: {
            model: { provider: string; modelId: string } | string | null
            options?: { effort: string | null }
        }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.setModel(sessionId, args.model, args.options)
        },
        onSuccess: async () => {
            await invalidateSession()
            await invalidateCursorModels()
        },
    })

    const setModel = useCallback(
        (model: { provider: string; modelId: string } | string | null, options?: { effort: string | null }) =>
            modelMutation.mutateAsync({ model, options }),
        [modelMutation.mutateAsync]
    )

    const modelReasoningEffortMutation = useMutation({
        mutationFn: async (modelReasoningEffort: string | null) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'codex' && agentFlavor !== 'opencode' && agentFlavor !== 'dsh') {
                throw new Error('Model reasoning effort is only supported for Codex, OpenCode, and DSH sessions')
            }
            if (agentFlavor === 'codex' && !codexCollaborationModeSupported) {
                throw new Error('Model reasoning effort is only supported for remote sessions')
            }
            await api.setModelReasoningEffort(sessionId, modelReasoningEffort)
        },
        onSuccess: () => void invalidateSession(),
    })

    const effortMutation = useMutation({
        mutationFn: async (effort: string | null) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.setEffort(sessionId, effort)
        },
        onSuccess: () => void invalidateSession(),
    })

    const serviceTierMutation = useMutation({
        mutationFn: async (serviceTier: string | null) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            if (agentFlavor !== 'codex') {
                throw new Error('Fast mode is only supported for Codex sessions')
            }
            if (!codexCollaborationModeSupported) {
                throw new Error('Fast mode is only supported for remote sessions')
            }
            await api.setServiceTier(sessionId, serviceTier)
        },
        onSuccess: () => void invalidateSession(),
    })

    const renameMutation = useMutation({
        mutationFn: async ({ name, titleLocked }: { name: string | undefined; titleLocked?: boolean }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.renameSession(sessionId, name, titleLocked)
        },
        onSuccess: () => void invalidateSession(),
    })

    const externalRefsMutation = useMutation({
        mutationFn: async (refs: import('@/types/api').ExternalRef[]) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.setSessionExternalRefs(sessionId, refs)
        },
        onSuccess: () => void invalidateSession(),
    })

    const upsertExternalRefMutation = useMutation({
        mutationFn: async (ref: import('@/types/api').ExternalRef) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.upsertSessionExternalRef(sessionId, ref)
        },
        onSuccess: () => void invalidateSession(),
    })

    const removePrimaryExternalRefMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.removePrimarySessionExternalRef(sessionId)
        },
        onSuccess: () => void invalidateSession(),
    })

    const titleSuggestionMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            const response = await api.suggestSessionTitle(sessionId)
            return response.title
        }
    })

    const summaryMutation = useMutation({
        mutationFn: async ({ text, titleLocked }: { text: string; titleLocked?: boolean }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.updateSessionSummary(sessionId, text, titleLocked)
        },
        onSuccess: () => void invalidateSession(),
    })

    const pinMutation = useMutation({
        mutationKey: sessionPinMutationKey(sessionId),
        mutationFn: async (mode: 'none' | 'project' | 'global') => {
            if (!api || !sessionId) throw new Error('Session unavailable')
            await api.setSessionPinMode(sessionId, mode)
            return { pinnedAfterRefresh: refreshPinnedState() }
        },
    })

    const blockedAckMutation = useMutation({
        mutationFn: async ({ reason, observed }: {
            reason: string; observed?: { at: number; key: string }
        }) => {
            if (!api || !sessionId) throw new Error('Session unavailable')
            await api.acknowledgeSessionBlocked(sessionId, reason, observed)
        },
        onSuccess: () => void invalidateSession(),
    })

    const deleteMutation = useMutation({
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            await api.deleteSession(sessionId)
        },
        onSuccess: async () => {
            if (!sessionId) return
            clearCodexQuestionReceipts(sessionId)
            queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) })
            clearMessageWindow(sessionId)
            await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        },
    })

    return {
        abortSession: abortMutation.mutateAsync,
        isAborting: abortMutation.isPending,
        archiveSession: archiveMutation.mutateAsync,
        reopenSession: async (handoff) => {
            // Check synchronously across surfaces, even before disabled controls re-render.
            if (queryClient.isMutating({ mutationKey: sessionReopenMutationKey(sessionId), exact: true })) return
            return reopenMutation.mutateAsync(handoff)
        },
        switchSession: switchMutation.mutateAsync,
        setPermissionMode: permissionMutation.mutateAsync,
        setCollaborationMode: collaborationMutation.mutateAsync,
        setCopilotAgentMode: copilotAgentModeMutation.mutateAsync,
        setMuseaiMode: museaiModeMutation.mutateAsync,
        setModel,
        setModelReasoningEffort: modelReasoningEffortMutation.mutateAsync,
        setEffort: effortMutation.mutateAsync,
        setServiceTier: serviceTierMutation.mutateAsync,
        renameSession: (name: string | undefined, titleLocked?: boolean) => renameMutation.mutateAsync({ name, titleLocked }),
        setExternalRefs: externalRefsMutation.mutateAsync,
        upsertExternalRef: upsertExternalRefMutation.mutateAsync,
        removePrimaryExternalRef: removePrimaryExternalRefMutation.mutateAsync,
        suggestSessionTitle: titleSuggestionMutation.mutateAsync,
        updateSessionSummary: (text: string, titleLocked?: boolean) => summaryMutation.mutateAsync({ text, titleLocked }),
        setPinMode: pinMutation.mutateAsync,
        acknowledgeBlocked: blockedAckMutation.mutateAsync,
        deleteSession: deleteMutation.mutateAsync,
        isPending: abortMutation.isPending
            || archiveMutation.isPending
            || reopenMutation.isPending
            || switchMutation.isPending
            || permissionMutation.isPending
            || collaborationMutation.isPending
            || copilotAgentModeMutation.isPending
            || museaiModeMutation.isPending
            // Without this the unblock dialog's confirm never disables, and a
            // double click writes two operator_unblock rows to the ledger.
            || blockedAckMutation.isPending
            || modelMutation.isPending
            || modelReasoningEffortMutation.isPending
            || effortMutation.isPending
            || serviceTierMutation.isPending
            || renameMutation.isPending
            || externalRefsMutation.isPending
            || upsertExternalRefMutation.isPending
            || removePrimaryExternalRefMutation.isPending
            || titleSuggestionMutation.isPending
            || summaryMutation.isPending
            || pinMutation.isPending
            || deleteMutation.isPending,
    }
}
