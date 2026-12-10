import { useCallback } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { CodexCollaborationMode, CopilotAgentMode, PermissionMode, SessionResponse, SessionsResponse } from '@/types/api'
import type { ReopenSessionResponse } from '@hapi/protocol/apiTypes'
import { queryKeys } from '@/lib/query-keys'
import { clearMessageWindow } from '@/lib/message-window-store'
import { isKnownFlavor } from '@hapi/protocol'

export const sessionModelMutationKey = (sessionId: string) => ['session-model', sessionId] as const
export const sessionArchiveMutationKey = (sessionId: string | null) => ['session-archive', sessionId] as const
export const sessionReopenMutationKey = (sessionId: string | null) => ['session-reopen', sessionId] as const
export const sessionReopenStatusMutationKey = (sessionId: string | null) => ['session-reopen-status', sessionId] as const
export const sessionPinMutationKey = (sessionId: string | null) => ['session-pin', sessionId] as const
const REOPEN_STATUS_TIMEOUT_MS = 15_000

export function useSessionActions(
    api: ApiClient | null,
    sessionId: string | null,
    agentFlavor?: string | null,
    codexCollaborationModeSupported?: boolean
): {
    abortSession: () => Promise<void>
    isAborting: boolean
    archiveSession: () => Promise<void>
    reopenSession: () => Promise<ReopenSessionResponse>
    checkReopenStatus: () => Promise<SessionResponse>
    hasPendingLifecycleAction: () => boolean
    switchSession: () => Promise<void>
    setPermissionMode: (mode: PermissionMode) => Promise<void>
    setCollaborationMode: (mode: CodexCollaborationMode) => Promise<void>
    setCopilotAgentMode: (mode: CopilotAgentMode) => Promise<void>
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
    setPinMode: (mode: 'none' | 'project' | 'global') => Promise<void>
    deleteSession: () => Promise<void>
    isPending: boolean
} {
    const queryClient = useQueryClient()

    const markConfirmedPresence = (targetSessionId: string, active: boolean) => {
        const now = Date.now()
        const stopped = active ? {} : { thinking: false, backgroundTaskCount: 0, derivedToolWork: false }
        const confirmLifecycle = <T extends { lifecycleState?: string }>(metadata: T | null): T | null => {
            if (!metadata) return metadata
            const wasArchived = metadata.lifecycleState === 'archived'
            if (active && wasArchived) return { ...metadata, lifecycleState: undefined }
            if (!active && !wasArchived) return { ...metadata, lifecycleState: 'archived' }
            return metadata
        }
        queryClient.setQueryData<SessionResponse | undefined>(queryKeys.session(targetSessionId), (previous) => {
            if (!previous?.session) return previous
            const metadata = confirmLifecycle(previous.session.metadata)
            if (previous.session.active === active && metadata === previous.session.metadata) return previous
            return {
                ...previous,
                session: {
                    ...previous.session,
                    active,
                    activeAt: previous.session.active === active ? previous.session.activeAt : Math.max(previous.session.activeAt, now),
                    metadata,
                    ...stopped,
                    ...(active ? {} : { activeTurnStartedAt: null, backgroundTasks: [] }),
                }
            }
        })
        queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
            if (!previous) return previous
            let changed = false
            const sessions = previous.sessions.map((summary) => {
                if (summary.id !== targetSessionId) return summary
                const metadata = confirmLifecycle(summary.metadata)
                if (summary.active === active && metadata === summary.metadata) return summary
                changed = true
                return {
                    ...summary,
                    active,
                    activeAt: summary.active === active ? summary.activeAt : Math.max(summary.activeAt, now),
                    metadata,
                    ...stopped,
                }
            })
            return changed ? { ...previous, sessions } : previous
        })
    }

    const refreshConfirmedSession = (targetSessionId: string, active: boolean) => {
        // Apply the confirmation before either GET. If reopen merged the source
        // away, leave its detail in place until the caller has handed off the draft.
        markConfirmedPresence(targetSessionId, active)
        void queryClient.invalidateQueries({ queryKey: queryKeys.session(targetSessionId) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
    }

    const invalidateSession = async () => {
        if (!sessionId) return
        await queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) })
        await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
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
        onSuccess: () => { if (sessionId) refreshConfirmedSession(sessionId, false) },
    })

    const reopenMutation = useMutation<ReopenSessionResponse, Error, void>({
        mutationKey: sessionReopenMutationKey(sessionId),
        mutationFn: async () => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            return await api.reopenSession(sessionId)
        },
        onSuccess: (result) => refreshConfirmedSession(result.sessionId, true),
    })

    const reopenStatusMutation = useMutation({
        mutationKey: sessionReopenStatusMutationKey(sessionId),
        mutationFn: async () => {
            if (!api || !sessionId) throw new Error('Session unavailable')
            return await api.getSession(sessionId, { signal: AbortSignal.timeout(REOPEN_STATUS_TIMEOUT_MS) })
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
            queryClient.removeQueries({ queryKey: queryKeys.session(sessionId) })
            clearMessageWindow(sessionId)
            await queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        },
    })

    return {
        abortSession: abortMutation.mutateAsync,
        isAborting: abortMutation.isPending,
        archiveSession: archiveMutation.mutateAsync,
        reopenSession: reopenMutation.mutateAsync,
        checkReopenStatus: reopenStatusMutation.mutateAsync,
        hasPendingLifecycleAction: () =>
            queryClient.isMutating({ mutationKey: sessionArchiveMutationKey(sessionId), exact: true }) > 0
            || queryClient.isMutating({ mutationKey: sessionReopenMutationKey(sessionId), exact: true }) > 0
            || queryClient.isMutating({ mutationKey: sessionReopenStatusMutationKey(sessionId), exact: true }) > 0,
        switchSession: switchMutation.mutateAsync,
        setPermissionMode: permissionMutation.mutateAsync,
        setCollaborationMode: collaborationMutation.mutateAsync,
        setCopilotAgentMode: copilotAgentModeMutation.mutateAsync,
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
        deleteSession: deleteMutation.mutateAsync,
        isPending: abortMutation.isPending
            || archiveMutation.isPending
            || reopenMutation.isPending
            || switchMutation.isPending
            || permissionMutation.isPending
            || collaborationMutation.isPending
            || copilotAgentModeMutation.isPending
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
