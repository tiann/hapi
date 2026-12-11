import { useCallback } from 'react'
import { useMutation, useMutationState, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol'
import { ReopenResponseError, type ApiClient } from '@/api/client'
import type { CodexCollaborationMode, CopilotAgentMode, PermissionMode, Session, SessionsResponse } from '@/types/api'
import type { ReopenSessionResponse } from '@hapi/protocol/apiTypes'
import { queryKeys } from '@/lib/query-keys'
import { clearMessageWindow } from '@/lib/message-window-store'
import { isKnownFlavor } from '@hapi/protocol'
import { composerDraftWasHandedOff } from '@/lib/composer-draft-transfer'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import { transferReopenDraft } from '@/hooks/useComposerDraft'
import { useIsCurrentToastConnection, useRemoveReopenToast } from '@/lib/toast-context'
import { isReopenUnconfirmed } from '@/lib/reopenError'
import { applyReopenLiveUpdate, withReopenLiveUpdates, type ReopenLiveUpdates } from '@/lib/sessionDetailRead'

export const sessionModelMutationKey = (sessionId: string) => ['session-model', sessionId] as const
export const sessionArchiveMutationKey = (sessionId: string | null) => ['session-archive', sessionId] as const
export const sessionReopenMutationKey = (sessionId: string | null) => ['session-reopen', sessionId] as const
export const sessionReopenStatusMutationKey = (sessionId: string | null) => ['session-reopen-status', sessionId] as const
export const sessionPinMutationKey = (sessionId: string | null) => ['session-pin', sessionId] as const
const REOPEN_STATUS_TIMEOUT_MS = 15_000

type ReopenStatus = 'online' | 'offline' | 'archived' | 'pending' | 'quarantined'
type ReopenStatusResult = { sessionId: string; status: ReopenStatus; canRetryOffline: boolean }
type ReopenOrigin = { fromDetail?: boolean; followReplacement?: boolean }
type ReopenOptions = ReopenOrigin & { retryOffline?: boolean }
type UnconfirmedReopen = { followReplacement: boolean; canRetryOffline: boolean }
type ReopenResult = ReopenSessionResponse & { finalState?: 'archived' | 'offline' }

// A dismissed toast or an unmounted list does not resolve the Hub operation.
// Scope the shared guard to the query client and authenticated connection.
const unconfirmedReopens = new WeakMap<() => boolean, WeakMap<QueryClient, Map<string, UnconfirmedReopen>>>()
type ReopenResolutionListener = (sourceId: string, targetId: string) => void
const reopenResolutionListeners = new WeakMap<QueryClient, Set<ReopenResolutionListener>>()

export function subscribeToReopenResolution(client: QueryClient, listener: ReopenResolutionListener): () => void {
    const listeners = reopenResolutionListeners.get(client) ?? new Set<ReopenResolutionListener>()
    reopenResolutionListeners.set(client, listeners)
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

function getUnconfirmedReopens(connection: () => boolean, queryClient: QueryClient): Map<string, UnconfirmedReopen> {
    let clients = unconfirmedReopens.get(connection)
    if (!clients) {
        clients = new WeakMap()
        unconfirmedReopens.set(connection, clients)
    }
    let sessions = clients.get(queryClient)
    if (!sessions) {
        sessions = new Map()
        clients.set(queryClient, sessions)
    }
    return sessions
}

export function useArchiveSessionWithRecoveryCleanup() {
    const queryClient = useQueryClient()
    const isCurrentConnection = useIsCurrentToastConnection()
    const removeReopenToast = useRemoveReopenToast()
    const unconfirmed = getUnconfirmedReopens(isCurrentConnection, queryClient)
    return async (sessionId: string, api: ApiClient) => {
        if (!isCurrentConnection()) throw new Error('Connection changed')
        await api.archiveSession(sessionId)
        if (!isCurrentConnection()) throw new Error('Connection changed')
        unconfirmed.delete(sessionId)
        removeReopenToast(sessionId)
    }
}

function readReopenReadiness(metadata: Session['metadata'] | undefined): 'pending' | 'quarantined' | undefined {
    const piAttempt = metadata?.piResumeAttempt?.state
    const ptyAttempt = metadata?.ptyResumeAttempt?.state
    // The runner can connect before native resume is ready. The Hub keeps the
    // attempt marker until readiness or cleanup is confirmed.
    if (piAttempt === 'quarantined' || ptyAttempt === 'quarantined') return 'quarantined'
    return piAttempt || ptyAttempt || metadata?.codexResumePending ? 'pending' : undefined
}

function classifyReopenStatus(session: Session): ReopenStatus {
    const readiness = readReopenReadiness(session.metadata)
    if (readiness) return readiness
    if (session.active) return 'online'
    return session.metadata?.lifecycleState === 'archived' ? 'archived' : 'offline'
}

function isReopenStillStarting(status: ReopenStatus): boolean {
    return status === 'pending' || status === 'quarantined'
}

export function subscribeToDefinitiveReopenFailure(client: QueryClient, connection: () => boolean, onFailure: (sessionId: string) => void) {
    return client.getMutationCache().subscribe(event => {
        if (event.type !== 'updated' || event.action.type !== 'error' || event.mutation.meta?.reopenConnection !== connection) return
        const [kind, id] = event.mutation.options.mutationKey ?? []
        if (kind === sessionReopenMutationKey(null)[0] && typeof id === 'string' && !isReopenUnconfirmed(event.action.error)) {
            onFailure(id)
        }
    })
}

export function subscribeToConfirmedSessionLifecycle(queryClient: QueryClient, onConfirmed: (sessionId: string, action: 'archive' | 'reopen') => void) {
    return queryClient.getMutationCache().subscribe(event => {
        if (event.type !== 'updated' || event.action.type !== 'success') return
        const [kind, sessionId] = event.mutation.options.mutationKey ?? []
        if (typeof sessionId !== 'string') return
        const result = event.action.data
        if (kind === sessionArchiveMutationKey(null)[0]) onConfirmed(sessionId, 'archive')
        else if ((kind === sessionReopenMutationKey(null)[0] && result)
            || (kind === sessionReopenStatusMutationKey(null)[0] && (result?.status === 'online' || result?.status === 'archived'
                || (result?.status === 'offline' && result.sessionId !== sessionId)))) {
            onConfirmed(sessionId, 'reopen')
        }
    })
}

export function subscribeToReopenStart(queryClient: QueryClient, onStart: (sessionId: string, fromDetail: boolean, followReplacement: boolean) => void) {
    return queryClient.getMutationCache().subscribe(event => {
        if (event.type !== 'updated' || event.action.type !== 'pending') return
        const [kind, sessionId] = event.mutation.options.mutationKey ?? []
        if (typeof sessionId !== 'string'
            || (kind !== sessionReopenMutationKey(null)[0] && kind !== sessionReopenStatusMutationKey(null)[0])) return
        const options = event.action.variables as ReopenOrigin | undefined
        onStart(sessionId, options?.fromDetail === true, options?.followReplacement === true)
    })
}

export function useBackgroundReopenPending(sessionId: string): boolean {
    const connection = useIsCurrentToastConnection()
    const pending = useMutationState({
        filters: {
            status: 'pending',
            predicate: mutation => {
                const [action] = mutation.options.mutationKey ?? []
                const origin = mutation.state.variables as ReopenOrigin | undefined
                return (action === 'session-reopen' || action === 'session-reopen-status') && !origin?.followReplacement
            },
        },
        select: mutation => ({ id: mutation.options.mutationKey?.[1], connection: mutation.meta?.reopenConnection }),
    })
    return pending.some(attempt => attempt.id === sessionId && attempt.connection === connection)
}

export function useSessionActions(
    api: ApiClient | null,
    sessionId: string | null,
    agentFlavor?: string | null,
    codexCollaborationModeSupported?: boolean
): {
    abortSession: () => Promise<void>
    isAborting: boolean
    archiveSession: () => Promise<void>
    reopenSession: (options?: ReopenOptions) => Promise<ReopenResult | null>
    checkReopenStatus: (origin?: ReopenOrigin) => Promise<ReopenStatusResult | null>
    hasUnconfirmedReopen: () => boolean
    shouldFollowUnconfirmedReopen: () => boolean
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
    /** #1717: dismiss blocked chrome with a required rationale. */
    acknowledgeBlocked: (input: { reason: string; observed?: { at: number; key: string } }) => Promise<void>
    deleteSession: () => Promise<void>
    isPending: boolean
} {
    const queryClient = useQueryClient()
    const isCurrentConnection = useIsCurrentToastConnection()
    const removeReopenToast = useRemoveReopenToast()
    const unconfirmed = getUnconfirmedReopens(isCurrentConnection, queryClient)
    const archiveWithRecoveryCleanup = useArchiveSessionWithRecoveryCleanup()
    const hasUnconfirmedReopen = () => !!sessionId && unconfirmed.has(sessionId)
    const resolveReopenRoute = (sourceId: string, targetId: string) => {
        reopenResolutionListeners.get(queryClient)?.forEach(listener => listener(sourceId, targetId))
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

    const withArchiveTracking = async <T,>(operation: (archives: ReadonlySet<string>) => Promise<T>): Promise<T> => {
        const archives = new Set<string>()
        const unsubscribe = subscribeToConfirmedSessionLifecycle(queryClient, (id, action) => {
            if (action === 'archive') archives.add(id)
        })
        try {
            return await operation(archives)
        } finally {
            unsubscribe()
        }
    }

    const preserveReplacementDraft = async (
        sourceId: string, targetId: string, archives: ReadonlySet<string>, updates: ReopenLiveUpdates, checkedRemoval?: symbol,
        needsVerification?: () => boolean,
    ) => {
        const canCommit = () => isCurrentConnection() && updates.get(targetId)?.removal === checkedRemoval && !needsVerification?.()
        const assertTargetAvailable = () => {
            if (!canCommit()) throw new ReopenResponseError(new Error('Replacement removed during reopen'))
        }
        assertTargetAvailable()
        if (sourceId !== targetId && !composerDraftWasHandedOff(sourceId)) {
            await transferReopenDraft(sourceId, targetId, canCommit).catch((error: unknown) => {
                assertTargetAvailable()
                console.warn('[composer-draft] transfer failed after reopen', error)
            })
            assertTargetAvailable()
            retargetSharePendingTransfer(sourceId, targetId)
        }
        if (!archives.has(targetId)) return true
        removeReopenToast(sourceId)
        return false
    }

    const readReopenTarget = async (id: string): Promise<Session> => {
        if (!api || !isCurrentConnection()) throw new Error('Connection changed')
        const { session } = await api.getSession(id, {
            fresh: true, signal: AbortSignal.timeout(REOPEN_STATUS_TIMEOUT_MS),
        })
        return session
    }

    const revalidateRemovedReopenTarget = async (sourceId: string) => {
        try {
            return await readReopenTarget(sourceId)
        } catch (error) {
            throw new ReopenResponseError(error)
        }
    }

    const refreshReopenTarget = (targetId: string) => {
        if (!isCurrentConnection()) return
        // Keep the source detail in place and let SSE or a refresh update presence.
        void queryClient.invalidateQueries({ queryKey: queryKeys.session(targetId) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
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
            if (!api || !sessionId || !isCurrentConnection()) {
                throw new Error('Session unavailable')
            }
            await archiveWithRecoveryCleanup(sessionId, api)
        },
        // Archive confirms cleanup, while SSE and refresh determine current presence.
        onSuccess: () => {
            if (!sessionId || !isCurrentConnection()) return
            void invalidateSession()
        },
    })

    const reopenMutation = useMutation<ReopenResult | null, Error, ReopenOptions | undefined>({
        mutationKey: sessionReopenMutationKey(sessionId),
        meta: { reopenConnection: isCurrentConnection },
        mutationFn: options => withArchiveTracking(archives => withReopenLiveUpdates(queryClient, async updates => {
            if (!api || !sessionId || !isCurrentConnection()) {
                throw new Error('Session unavailable')
            }
            const attempt = unconfirmed.get(sessionId)
            if (attempt && (!options?.retryOffline || !attempt.canRetryOffline)) {
                throw new ReopenResponseError(new Error('A reopen is still unconfirmed'))
            }
            if (attempt) attempt.canRetryOffline = false
            const listBeforeReopen = queryClient.getQueryState<SessionsResponse>(queryKeys.sessions)
            try {
                const result = await api.reopenSession(sessionId)
                const returnedId = result.sessionId
                const removal = updates.get(returnedId)?.removal
                const before = listBeforeReopen?.data?.sessions.find(session => session.id === returnedId)
                const needsVerification = () => {
                    const live = updates.get(returnedId)
                    const metadata = live?.metadata?.value
                    if (live?.active === false || metadata?.lifecycleState === 'archived' || readReopenReadiness(metadata)) return true

                    // A list refresh can see a stop or deletion without SSE. Even
                    // an identical response may omit a newly allocated replacement.
                    const latest = queryClient.getQueryState<SessionsResponse>(queryKeys.sessions)
                    if (!latest?.data) return false
                    if (latest.data === listBeforeReopen?.data && latest.dataUpdateCount === listBeforeReopen.dataUpdateCount) return false
                    const row = latest.data.sessions.find(session => session.id === returnedId)
                    if (!row) return true
                    return !row.active && (!before
                        || row.activeAt > before.activeAt || (row.activeAt === before.activeAt && before.active)
                        || (row.metadata?.lifecycleState === 'archived' && row.metadataVersion > before.metadataVersion))
                }
                if (!isCurrentConnection()) throw new Error('Connection changed')
                if (!removal && !needsVerification()) {
                    resolveReopenRoute(sessionId, returnedId)
                    try {
                        const canAnnounce = await preserveReplacementDraft(sessionId, returnedId, archives, updates, undefined, needsVerification)
                        unconfirmed.delete(sessionId)
                        return canAnnounce ? result : null
                    } catch (error) {
                        // A stop observed during the write requires the same fresh
                        // read as one observed before the POST response arrives.
                        if (!needsVerification() || !isCurrentConnection() || updates.get(returnedId)?.removal) throw error
                    }
                }

                try {
                    const verified = removal ? await revalidateRemovedReopenTarget(sessionId) : await readReopenTarget(returnedId)
                    if (updates.get(returnedId)?.removal !== removal) {
                        throw new Error('Replacement removed during reopen verification')
                    }
                    const targetId = verified.id
                    const checkedRemoval = targetId === returnedId ? removal : undefined
                    if (!isCurrentConnection()) return null
                    const needsReadiness = () => isReopenStillStarting(classifyReopenStatus(applyReopenLiveUpdate(verified, updates)))
                    if (needsReadiness()) {
                        throw new Error('Reopen readiness remains unconfirmed')
                    }
                    if (updates.get(targetId)?.removal === checkedRemoval) resolveReopenRoute(sessionId, targetId)
                    const canAnnounce = await preserveReplacementDraft(sessionId, targetId, archives, updates, checkedRemoval, needsReadiness)
                    unconfirmed.delete(sessionId)
                    if (!canAnnounce || archives.has(returnedId)) return null
                    const session = applyReopenLiveUpdate(verified, updates)
                    const status = classifyReopenStatus(session)
                    if (isReopenStillStarting(status)) {
                        throw new Error('Reopen readiness remains unconfirmed')
                    }
                    return { ...result, sessionId: targetId, ...(status !== 'online' ? { finalState: status } : {}) }
                } catch (error) {
                    if (!isCurrentConnection() || archives.has(returnedId)) return null
                    throw new ReopenResponseError(error)
                }
            } catch (error) {
                if (archives.has(sessionId)) return null
                if (isCurrentConnection()) {
                    if (isReopenUnconfirmed(error)) unconfirmed.set(sessionId, {
                        followReplacement: options?.followReplacement === true, canRetryOffline: false,
                    })
                    else unconfirmed.delete(sessionId)
                }
                throw error
            }
        })),
        onSuccess: result => { if (result) refreshReopenTarget(result.sessionId) },
    })

    const reopenStatusMutation = useMutation<ReopenStatusResult | null, Error, ReopenOrigin | undefined>({
        mutationKey: sessionReopenStatusMutationKey(sessionId),
        meta: { reopenConnection: isCurrentConnection },
        mutationFn: () => withArchiveTracking(async archives => {
            if (!api || !sessionId || !isCurrentConnection()) throw new Error('Session unavailable')
            const attempt = unconfirmed.get(sessionId)
            if (attempt) attempt.canRetryOffline = false
            let statusRead: { session: Session; canAnnounce: boolean }
            try {
                statusRead = await withReopenLiveUpdates(queryClient, async updates => {
                    let removedTarget: { id: string; removal: symbol | undefined } | undefined
                    for (const rechecking of [false, true]) {
                        const listBeforeRead = queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)
                        const session: Session = await (rechecking ? revalidateRemovedReopenTarget(sessionId) : readReopenTarget(sessionId))
                        const targetId = session.id
                        const checkedRemoval = removedTarget && removedTarget.id === targetId ? removedTarget.removal : undefined
                        let lastList = listBeforeRead
                        let wasListed = lastList?.sessions.some(row => row.id === targetId) ?? false
                        let droppedFromList = false
                        const targetRemoved = () => {
                            if (updates.get(targetId)?.removal !== checkedRemoval || droppedFromList) return true
                            const list = queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)
                            if (targetId === sessionId || !list || list === lastList) return false
                            // An absent row can precede the replacement's first appearance.
                            // Only a disappearance from the list calls for another fresh read.
                            lastList = list
                            const listed = list.sessions.some(row => row.id === targetId)
                            droppedFromList = wasListed && !listed
                            wasListed = listed
                            return droppedFromList
                        }
                        if (!isCurrentConnection()) throw new Error('Connection changed')
                        if (!targetRemoved()) {
                            if (targetId !== sessionId) resolveReopenRoute(sessionId, targetId)
                            const needsReadiness = () => isReopenStillStarting(classifyReopenStatus(applyReopenLiveUpdate(session, updates)))
                            try {
                                const canAnnounce = needsReadiness()
                                    ? !archives.has(targetId)
                                    : await preserveReplacementDraft(sessionId, targetId, archives, updates, checkedRemoval, () =>
                                        targetRemoved() || needsReadiness())
                                return { session: applyReopenLiveUpdate(session, updates), canAnnounce }
                            } catch (error) {
                                if (!isCurrentConnection() || !targetRemoved()) throw error
                            }
                        }
                        removedTarget = { id: targetId, removal: updates.get(targetId)?.removal }
                    }
                    throw new ReopenResponseError(new Error('Replacement removed during reopen verification'))
                })
            } catch (error) {
                if (archives.has(sessionId)) return null
                if (isCurrentConnection() && isReopenUnconfirmed(error) && !unconfirmed.has(sessionId)) {
                    unconfirmed.set(sessionId, { followReplacement: attempt?.followReplacement ?? false, canRetryOffline: false })
                }
                throw error
            }
            if (!isCurrentConnection()) throw new Error('Connection changed')
            const { session, canAnnounce } = statusRead
            if (!canAnnounce) {
                unconfirmed.delete(sessionId)
                return null
            }
            const status = classifyReopenStatus(session)
            if (session.id === sessionId && (status === 'online' || status === 'archived')) {
                resolveReopenRoute(sessionId, sessionId)
            }
            // The Hub can reconcile persisted attempts on an explicit retry. An
            // offline replacement must still be accessed through its own ID.
            const canRetryOffline = session.id === sessionId && !session.active && status !== 'archived'
            if (status === 'online' || status === 'archived' || (status === 'offline' && session.id !== sessionId)) {
                unconfirmed.delete(sessionId)
            } else {
                unconfirmed.set(sessionId, {
                    followReplacement: attempt?.followReplacement ?? false,
                    canRetryOffline,
                })
            }
            return { sessionId: session.id, status, canRetryOffline }
        }),
        onSuccess: result => { if (result) refreshReopenTarget(result.sessionId) },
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
        hasUnconfirmedReopen,
        shouldFollowUnconfirmedReopen: () => !!sessionId && unconfirmed.get(sessionId)?.followReplacement === true,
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
        acknowledgeBlocked: blockedAckMutation.mutateAsync,
        deleteSession: deleteMutation.mutateAsync,
        isPending: abortMutation.isPending
            || archiveMutation.isPending
            || reopenMutation.isPending
            || switchMutation.isPending
            || permissionMutation.isPending
            || collaborationMutation.isPending
            || copilotAgentModeMutation.isPending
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
