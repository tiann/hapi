import { isLiveLifecycleState } from '@hapi/protocol/sessionLifecycle'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useLocation } from '@tanstack/react-router'
import { getSessionReplacementNavigation, PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { NativeAppPromoButton } from '@/components/NativeAppPromo'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import type { Session } from '@/types/api'
import type { ApiClient } from '@/api/client'
import { isTelegramApp } from '@/hooks/useTelegram'
import { sessionArchiveMutationKey, sessionModelMutationKey, sessionReopenMutationKey, sessionReopenStatusMutationKey, subscribeToConfirmedSessionLifecycle, subscribeToReopenStart, useSessionActions } from '@/hooks/mutations/useSessionActions'
import { SessionActionMenu } from '@/components/SessionActionMenu'
import { SessionExportDialog } from '@/components/SessionExportDialog'
import { RenameSessionDialog } from '@/components/RenameSessionDialog'
import { LinkPrDialog } from '@/components/LinkPrDialog'
import { ArchiveSessionDialog } from '@/components/ArchiveSessionDialog'
import { SessionLifecycleProgress } from '@/components/SessionLifecycleProgress'
import { LoaderIcon } from '@/components/icons'
import { DeleteSessionDialog } from '@/components/DeleteSessionDialog'
import { useScratchlistCount } from '@/lib/use-scratchlist-count'
import { canRetryReopen, isReopenUnconfirmed, reopenErrorMessage, reopenErrorMessageKey } from '@/lib/reopenError'
import { inactiveSessionCanResume } from '@/lib/sessionResume'
import { formatReasoningLabel, getReasoningEffortForFlavor } from '@/lib/codexStatusLabels'
import { getSessionModelLabel } from '@/lib/sessionModelLabel'
import { useTranslation } from '@/lib/use-translation'
import { AgentFlavorIcon } from '@/components/AgentFlavorIcon'
import { isFastServiceTier } from '@/components/AssistantChat/codexFastMode'
import { getSessionTitle } from '@/lib/sessionTitle'
import { getSessionProjectLabel, getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { useAddToast, useIsCurrentToastConnection, useRemoveReopenToast, type Toast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { markCodexSessionsImported } from '@/lib/codexImportedSessions'
import { useFeatures } from '@/hooks/queries/useFeatures'
import { useSessionInputTranslation } from '@/hooks/useSessionInputTranslation'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    getPrimaryGithubPrRef,
    resolveGithubPrChipDisplay
} from '@hapi/protocol'
import { formatGithubPrChipDetailParts } from '@/components/SessionPrChip'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import { useSessionHeaderMetadata } from '@/hooks/useSessionHeaderMetadata'
import { formatSessionHeaderTimestamp } from '@/lib/sessionHeaderTimestamp'
import { selectMobileSessionHeaderSecondary } from '@/lib/sessionHeaderMobileMetadata'
import { useMinuteTick } from '@/hooks/useMinuteTick'

function EnterReplacementLink({ sourceId, targetId, linkRef }: {
    sourceId: string; targetId: string; linkRef: React.Ref<HTMLAnchorElement>
}) {
    const { t } = useTranslation()
    const pathname = useLocation({ select: location => location.pathname })
    return <Link ref={linkRef} {...getSessionReplacementNavigation(sourceId, pathname)}
        params={{ sessionId: targetId }} {...PRESERVE_SESSION_SIDEBAR_SCROLL}
        className="rounded-md px-2 py-2 text-sm font-medium text-[var(--app-link)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]">
        {t('session.action.enter')}
    </Link>
}

/** Same preference order as session-list chips: display label → host → short id. */
export function resolveSessionHeaderMachineLabel(
    session: Session,
    labelsById: Record<string, string>
): string | null {
    const machineId = session.metadata?.machineId?.trim() || null
    if (machineId && labelsById[machineId]) {
        return labelsById[machineId]
    }
    const host = session.metadata?.host?.trim()
    if (host) {
        return host
    }
    if (machineId) {
        return machineId.slice(0, 8)
    }
    return null
}

function FilesIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6" />
        </svg>
    )
}

function OutlineIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M8 6h13" />
            <path d="M8 12h13" />
            <path d="M8 18h13" />
            <path d="M3 6h.01" />
            <path d="M3 12h.01" />
            <path d="M3 18h.01" />
        </svg>
    )
}

function ConciseViewIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
            <path d="M8 9h8" />
            <path d="M8 13h5" />
        </svg>
    )
}

function headerToggleClass(active: boolean): string {
    return `flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
        active
            ? 'bg-[var(--app-button)] text-[var(--app-button-text)] hover:opacity-90'
            : 'text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]'
    }`
}

function TerminalIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className}>
            <polyline points="4 17 10 11 4 5" />
            <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
    )
}

function MoreVerticalIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="currentColor"
            className={props.className}
        >
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
        </svg>
    )
}

function ModelChangingStatus() {
    const { t } = useTranslation()
    return (
        <span data-testid="session-header-model-changing" className="inline-flex items-center gap-1" title={t('session.modelChange.pendingTooltip')}>
            <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border border-current border-r-transparent" />
            <span>{t('session.modelChange.pending')}</span>
        </span>
    )
}

export function SessionHeader(props: {
    session: Session
    serviceTier?: string | null
    onBack: () => void
    onToggleFiles?: () => void
    filesActive?: boolean
    onToggleOutline?: () => void
    outlineActive?: boolean
    onToggleConciseView?: () => void
    conciseViewActive?: boolean
    onToggleTerminal?: () => void
    terminalActive?: boolean
    api: ApiClient | null
    titleSuggestionAvailable?: boolean
    canReopen?: boolean
    reopenDisabledReason?: string
    reopenHint?: string
    reopenFeedbackTarget?: HTMLElement | null
    onSessionDeleted?: () => void
    onSessionReopened?: (newSessionId: string) => void
    readOnly?: boolean
    replacementId?: string | null
}) {
    const { t, locale } = useTranslation()
    const queryClient = useQueryClient()
    const addToast = useAddToast()
    const removeReopenToast = useRemoveReopenToast()
    const isCurrentConnection = useIsCurrentToastConnection()
    const { session, onSessionDeleted, onSessionReopened } = props
    const api = props.readOnly ? null : props.api
    const title = useMemo(() => getSessionTitle(session), [session])
    const projectPath = getSessionProjectPath(session.metadata)
    const projectLabel = projectPath ? getSessionProjectLabel(projectPath) : null
    const worktreeBranch = session.metadata?.worktree?.branch?.trim() || null
    const { preferences: headerMetadata } = useSessionHeaderMetadata()
    const modelLabel = getSessionModelLabel(session)
    const isModelChanging = useIsMutating({
        mutationKey: sessionModelMutationKey(session.id),
        exact: true,
    }) > 0
    const agentFlavor = session.metadata?.flavor ?? null
    const agentLabel = agentFlavor?.trim() || null
    const reasoningEffort = getReasoningEffortForFlavor(
        agentFlavor,
        session.modelReasoningEffort,
        session.effort
    )
    const reasoningLabel = reasoningEffort
        ? formatReasoningLabel(reasoningEffort, headerMetadata.showLabels)
        : null
    // Match expected Fast badge semantics (#1004): only explicit service tier, no effort/model heuristics.
    const showFastBadge = agentFlavor === 'codex' && isFastServiceTier(props.serviceTier ?? session.serviceTier)
    const createdAtLabel = headerMetadata.createdAt ? formatSessionHeaderTimestamp(session.createdAt, locale) : null
    const updatedAtLabel = headerMetadata.updatedAt ? formatSessionHeaderTimestamp(session.updatedAt, locale) : null
    const codexSessionId = session.metadata?.flavor === 'codex'
        ? session.metadata.codexSessionId?.trim() || null
        : null
    const piSessionId = session.metadata?.flavor === 'pi'
        ? session.metadata.piSessionId?.trim() || null
        : null
    const { machines } = useMachines(api, Boolean(api))
    const machineLabelsById = useMachineLabels(machines)
    const machineLabel = useMemo(
        () => resolveSessionHeaderMachineLabel(session, machineLabelsById),
        [session, machineLabelsById]
    )
    const lastActiveAt = session.activeAt || session.updatedAt || session.createdAt
    // Relative labels cross minute/hour boundaries without new patches; tick
    // once a minute so "just now" does not freeze forever on inactive sessions.
    const relativeTimeTick = useMinuteTick(headerMetadata.lastActive)
    const ageLabel = useMemo(
        () => (headerMetadata.lastActive && lastActiveAt > 0 ? formatRelativeTime(lastActiveAt, t) : null),
        [headerMetadata.lastActive, lastActiveAt, t, relativeTimeTick]
    )
    const ageAbsolute = ageLabel ? formatAbsoluteDateTime(lastActiveAt) : null
    const mobileSecondary = selectMobileSessionHeaderSecondary({
        project: headerMetadata.project && projectLabel !== null,
        model: headerMetadata.model && modelLabel !== null,
        reasoning: headerMetadata.reasoning && reasoningLabel !== null,
        machine: headerMetadata.machine && machineLabel !== null,
        lastActive: ageLabel !== null,
        updatedAt: updatedAtLabel !== null,
        createdAt: createdAtLabel !== null,
        worktree: headerMetadata.worktree && Boolean(worktreeBranch),
        fastMode: headerMetadata.fastMode && showFastBadge,
    })
    const showMobileMetadata = (headerMetadata.agent && agentLabel !== null) || mobileSecondary !== null

    const [menuOpen, setMenuOpen] = useState(false)
    const [menuAnchorPoint, setMenuAnchorPoint] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
    const menuId = useId()
    const menuAnchorRef = useRef<HTMLButtonElement | null>(null)
    const replacementLinkRef = useRef<HTMLAnchorElement | null>(null)
    const [renameOpen, setRenameOpen] = useState(false)
    const [linkPrOpen, setLinkPrOpen] = useState(false)
    const [exportOpen, setExportOpen] = useState(false)
    const [archiveOpen, setArchiveOpen] = useState(false)
    const [deleteOpen, setDeleteOpen] = useState(false)
    const [isSyncingCodex, setIsSyncingCodex] = useState(false)
    const [isSyncingPi, setIsSyncingPi] = useState(false)
    const { features } = useFeatures(api)
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const prChipDisplay = features?.prChipDisplay
    const primaryPrRef = getPrimaryGithubPrRef(session.metadata?.externalRefs)
    const prClockTick = useMinuteTick(githubPrAwarenessEnabled && Boolean(primaryPrRef))
    const linkedPr = useMemo(() => {
        if (!githubPrAwarenessEnabled || !primaryPrRef) return null
        void prClockTick
        const nowMs = Date.now()
        const profile = prChipDisplay ?? DEFAULT_PR_CHIP_DISPLAY
        const display = resolveGithubPrChipDisplay(primaryPrRef, profile, nowMs)
        const parts = formatGithubPrChipDetailParts(primaryPrRef, display, t)
        return {
            glyph: parts.glyph,
            detail: parts.detail,
            href: primaryPrRef.url
        }
    }, [githubPrAwarenessEnabled, primaryPrRef, prChipDisplay, prClockTick, t])

    const { archiveSession, reopenSession, checkReopenStatus: readReopenStatus, hasUnconfirmedReopen, shouldFollowUnconfirmedReopen, hasPendingLifecycleAction, renameSession, upsertExternalRef, removePrimaryExternalRef, suggestSessionTitle, updateSessionSummary, setPinMode, deleteSession, isPending: isActionPending } = useSessionActions(
        props.api,
        session.id,
        session.metadata?.flavor ?? null
    )
    const checkingReopenOutcome = hasUnconfirmedReopen()
    const isArchiving = useIsMutating({ mutationKey: sessionArchiveMutationKey(session.id), exact: true }) > 0
    const isReopening = useIsMutating({ mutationKey: sessionReopenMutationKey(session.id), exact: true }) > 0
    const isCheckingReopenStatus = useIsMutating({ mutationKey: sessionReopenStatusMutationKey(session.id), exact: true }) > 0
    const isPending = isActionPending || isArchiving || isReopening
    const [reopenFeedback, setReopenFeedback] = useState<{
        sessionId: string
        kind: 'success' | 'error' | 'unconfirmed' | 'checking'
        body?: string
        retry?: boolean
        retryOffline?: boolean
    } | null>(null)
    // A sidebar reopen can outlive its row and its notification. The retained
    // transcript can still recover the original operation through the shared state.
    const reopenResult: typeof reopenFeedback = isArchiving ? null
        : reopenFeedback?.sessionId === session.id ? reopenFeedback
            : props.readOnly && checkingReopenOutcome ? {
                sessionId: session.id,
                kind: isCheckingReopenStatus ? 'checking' : 'unconfirmed',
            } : null
    const mountedSession = useRef<string | null>(null)
    const readOnlyRef = useRef(props.readOnly)
    useLayoutEffect(() => { readOnlyRef.current = props.readOnly }, [props.readOnly])
    const reopenInProgress = useRef(false)
    const followReopenReplacement = useRef(true)
    const reopenRecoveryFocused = useRef(false)
    const unconfirmedNotice = useRef<Omit<Toast, 'id'> | null>(null)
    useLayoutEffect(() => {
        mountedSession.current = session.id
        setReopenFeedback(current => current?.sessionId === session.id ? null : current)
        return () => {
            mountedSession.current = null
            const notice = unconfirmedNotice.current
            unconfirmedNotice.current = null
            // A replacement can remove this detail view along with the source row.
            if (notice) addToast(notice)
        }
    }, [session.id, addToast])
    useLayoutEffect(() => subscribeToConfirmedSessionLifecycle(queryClient, (id, action) => {
        if (id !== session.id || (action === 'reopen' && !unconfirmedNotice.current)) return
        if (!isCurrentConnection()) return
        unconfirmedNotice.current = null
        setReopenFeedback(null)
    }), [isCurrentConnection, queryClient, session.id])
    useLayoutEffect(() => subscribeToReopenStart(queryClient, (id, fromDetail) => {
        if (fromDetail || id !== session.id || !isCurrentConnection()) return
        unconfirmedNotice.current = null
        setReopenFeedback(null)
    }), [isCurrentConnection, queryClient, session.id])
    useLayoutEffect(() => {
        if (!reopenRecoveryFocused.current || (reopenResult && reopenResult.kind !== 'success' && !isReopening)) return
        reopenRecoveryFocused.current = false
        if (document.activeElement === document.body) {
            (replacementLinkRef.current ?? menuAnchorRef.current)?.focus({ preventScroll: true })
        }
    }, [reopenResult, isReopening])
    useEffect(() => {
        if (reopenResult?.kind !== 'success') return undefined
        const timer = window.setTimeout(() => setReopenFeedback(current => current === reopenResult ? null : current), 6000)
        return () => window.clearTimeout(timer)
    }, [reopenResult])

    const handleSetPinMode = async (mode: 'none' | 'project' | 'global') => {
        try {
            await setPinMode(mode)
        } catch (error) {
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        }
    }
    const inputTranslation = useSessionInputTranslation(api, session)
    const handleToggleTranslateInput = async () => {
        try {
            await inputTranslation.toggle()
        } catch (error) {
            addToast({
                title: t('dialog.error.default'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        }
    }
    // tiann/hapi#893: surface the scratchlist entry count in the
    // delete-confirm copy so the operator knows what cascades when they
    // confirm. Read-only hook reuses the cache filled by SessionChat -
    // no extra network when both components are mounted.
    const scratchlistCount = useScratchlistCount(session.id, api)

    const handleDelete = async () => {
        await deleteSession()
        onSessionDeleted?.()
    }

    const reportReopenSuccess = (targetId: string) => {
        if (!isCurrentConnection()) return
        const inDetail = mountedSession.current === session.id
        if (targetId !== session.id) {
            if (inDetail) {
                setReopenFeedback(null)
                if (followReopenReplacement.current) onSessionReopened?.(targetId)
            }
        }
        if (targetId !== session.id || !inDetail) {
            addToast({ title: t('session.reopened.title'), body: title, sessionId: targetId, url: '', reopenFeedback: { key: session.id } })
        } else {
            removeReopenToast(session.id)
            setReopenFeedback({ sessionId: session.id, kind: 'success' })
        }
    }

    const reportReopenFailure = (body: string, retry: boolean, unconfirmed = false, retryOffline = false) => {
        if (!isCurrentConnection()) return
        const notice: Omit<Toast, 'id'> = {
            title: t(unconfirmed ? 'dialog.reopen.unconfirmed' : 'dialog.reopen.errorTitle'),
            body: `${title} · ${body}`,
            sessionId: '', url: '', reopenFeedback: { key: session.id, unconfirmed },
            action: unconfirmed ? { label: t('dialog.reopen.checkStatus'), onClick: () => void checkReopenStatus() }
                : retry ? { label: t('button.retry'), onClick: () => void handleReopen(false) } : undefined,
            secondaryAction: retryOffline ? { label: t('button.retry'), onClick: () => void handleReopen(false, true) } : undefined,
        }
        if (mountedSession.current === session.id) {
            unconfirmedNotice.current = unconfirmed ? notice : null
            setReopenFeedback(unconfirmed ? { sessionId: session.id, kind: 'unconfirmed', body, retryOffline }
                : { sessionId: session.id, kind: 'error', body, retry })
            return
        }
        addToast(notice)
    }

    const reportReopenStopped = (targetId: string, archived: boolean) => {
        if (!isCurrentConnection()) return
        if (mountedSession.current === session.id) setReopenFeedback(null)
        const message = archived ? 'dialog.reopen.finalArchived'
            : targetId === session.id ? 'dialog.reopen.finalOffline' : 'dialog.reopen.replacementOffline'
        addToast({ title: t(message),
            body: title, sessionId: targetId, url: '', sessionLinkLabel: t('session.action.view'), reopenFeedback: { key: session.id } })
    }

    const reportReopenError = (error: unknown, fromStatusCheck = false) => {
        const retry = canRetryReopen(error)
        if (fromStatusCheck && retry) reportReopenFailure(t('dialog.reopen.checkFailed'), false, true)
        else if (isReopenUnconfirmed(error)) reportReopenFailure(reopenErrorMessage(error, t('dialog.reopen.unconfirmedDescription')), false, true)
        else reportReopenFailure(reopenErrorMessage(error, t(reopenErrorMessageKey(error))), retry)
    }

    const checkReopenStatus = async () => {
        if (!props.api || !isCurrentConnection() || reopenInProgress.current || hasPendingLifecycleAction()) return
        followReopenReplacement.current = shouldFollowUnconfirmedReopen()
        reopenInProgress.current = true
        unconfirmedNotice.current = null
        const inDetail = mountedSession.current === session.id
        if (inDetail) {
            removeReopenToast(session.id)
            setReopenFeedback({ sessionId: session.id, kind: 'checking' })
        } else {
            addToast({
                title: t('dialog.reopen.checkingStatus'), body: title,
                sessionId: '', url: '', reopenFeedback: { key: session.id, checking: true },
                action: { label: t('dialog.reopen.checkingStatus'), onClick: () => {} },
            })
        }
        try {
            const result = await readReopenStatus({ fromDetail: true, followReplacement: followReopenReplacement.current })
            if (!isCurrentConnection()) return
            if (!result) {
                if (mountedSession.current === session.id) setReopenFeedback(null)
                return
            }
            const { sessionId: targetId, status, canRetryOffline } = result
            if (status === 'online') reportReopenSuccess(targetId)
            else if (status === 'archived' && targetId === session.id) {
                if (mountedSession.current === session.id) removeReopenToast(session.id)
                reportReopenFailure(t('dialog.reopen.archivedRetry'), true)
            } else if (status === 'pending' || status === 'quarantined') {
                const message = canRetryOffline ? 'dialog.reopen.cleanupRetry'
                    : status === 'pending' ? 'dialog.reopen.runnerPending' : 'dialog.reopen.cleanupPending'
                reportReopenFailure(t(message), false, true, canRetryOffline)
            } else if (targetId !== session.id) {
                reportReopenStopped(targetId, status === 'archived')
            } else reportReopenFailure(t('dialog.reopen.stillOffline'), false, true, canRetryOffline)
        } catch (error) {
            reportReopenError(error, true)
        } finally {
            reopenInProgress.current = false
        }
    }

    const handleReopen = async (followReplacement = true, retryOffline = false) => {
        if (readOnlyRef.current || reopenInProgress.current || hasPendingLifecycleAction()) return
        if (!retryOffline && hasUnconfirmedReopen()) return await checkReopenStatus()
        followReopenReplacement.current = followReplacement
        reopenInProgress.current = true
        unconfirmedNotice.current = null
        removeReopenToast(session.id)
        if (mountedSession.current === session.id) {
            setReopenFeedback(null)
        }
        try {
            const result = await reopenSession({ followReplacement, retryOffline, fromDetail: true })
            if (result?.finalState) reportReopenStopped(result.sessionId, result.finalState === 'archived')
            else if (result) reportReopenSuccess(result.sessionId)
        } catch (error) {
            reportReopenError(error)
        } finally {
            reopenInProgress.current = false
        }
    }

    const checkingStatus = reopenResult?.kind === 'checking'
    const canCheckStatus = reopenResult?.kind === 'unconfirmed' || checkingStatus
    const canRetry = !props.readOnly && reopenResult?.retry
    const statusFeedback = reopenResult ? (
        <div className="mx-auto flex w-full max-w-content items-center justify-between gap-2 px-3 py-2 text-sm">
            <div className="min-w-0 [overflow-wrap:anywhere]" role={reopenResult.kind === 'error' ? 'alert' : 'status'}>
                {reopenResult.kind === 'success' ? (
                    <span className="text-[var(--app-badge-success-text)]">{t('session.reopened.title')}</span>
                ) : (
                    <>
                        <div className={checkingStatus ? 'text-[var(--app-hint)]' : 'text-[var(--app-badge-error-text)]'}>
                            {t(checkingStatus ? 'dialog.reopen.checkingStatus'
                                : canCheckStatus ? 'dialog.reopen.unconfirmed' : 'dialog.reopen.errorTitle')}
                        </div>
                        {reopenResult.body || (canCheckStatus && !checkingStatus) ? (
                            <div className="text-xs text-[var(--app-hint)]">{reopenResult.body ?? t('dialog.reopen.unconfirmedDescription')}</div>
                        ) : null}
                    </>
                )}
            </div>
            {canCheckStatus || canRetry ? <div className="flex shrink-0 flex-col items-end">
                <button
                    type="button"
                    aria-disabled={checkingStatus || isCheckingReopenStatus || isReopening || undefined}
                    aria-label={checkingStatus ? t('dialog.reopen.checkingStatus') : undefined}
                    className="min-h-8 shrink-0 rounded px-2 text-xs font-medium text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] aria-disabled:opacity-70 [@media(pointer:coarse)]:min-h-11"
                    onClick={event => {
                        if (checkingStatus) return
                        reopenRecoveryFocused.current = document.activeElement === event.currentTarget
                        if (canCheckStatus) void checkReopenStatus()
                        else void handleReopen(followReopenReplacement.current)
                    }}
                >{checkingStatus ? <LoaderIcon className="h-4 w-4 motion-safe:animate-spin" />
                    : t(canCheckStatus ? 'dialog.reopen.checkStatus' : 'button.retry')}</button>
                {!props.readOnly && reopenResult.retryOffline ? <button
                    type="button"
                    className="min-h-8 rounded px-2 text-xs font-medium text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11"
                    onClick={event => {
                        reopenRecoveryFocused.current = document.activeElement === event.currentTarget
                        void handleReopen(followReopenReplacement.current, true)
                    }}
                >{t('button.retry')}</button> : null}
            </div> : null}
        </div>
    ) : null
    const reopenFeedbackContent = statusFeedback && props.reopenFeedbackTarget
        ? createPortal(statusFeedback, props.reopenFeedbackTarget)
        : statusFeedback
    // Entering the replacement before recovery finishes can leave the source draft behind.
    const enterReplacementId = isReopening || isCheckingReopenStatus || checkingReopenOutcome ? null : props.replacementId

    const handleSyncCodex = async () => {
        if (!api || !codexSessionId || isSyncingCodex || session.active) return

        setIsSyncingCodex(true)
        try {
            // 中文注释：手动同步必须携带当前会话归属机器和目录；多台 runner 在线时后端不能靠猜。
            const result = await api.syncCodexSession({
                sessionIds: [codexSessionId],
                cwd: typeof session.metadata?.path === 'string' ? session.metadata.path : undefined,
                machineId: typeof session.metadata?.machineId === 'string' ? session.metadata.machineId : undefined
            })
            if (!result.success) {
                throw new Error(result.error || t('codexSync.failed.body'))
            }

            markCodexSessionsImported([codexSessionId])
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.session(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.messages(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            ])
            addToast({
                title: t('codexSync.manual.success.title'),
                body: (result.syncedCount ?? 1) === 0
                    ? t('codexSync.manual.success.noNewMessages')
                    : t('codexSync.manual.success.body', { n: result.syncedCount ?? 1 }),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } catch (error) {
            addToast({
                title: t('codexSync.manual.failed.title'),
                body: error instanceof Error ? error.message : t('codexSync.failed.body'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } finally {
            setIsSyncingCodex(false)
        }
    }

    const handleSyncPi = async () => {
        if (!api || !piSessionId || session.active || isSyncingPi) return

        setIsSyncingPi(true)
        try {
            const result = await api.importPiSessions({
                sessionIds: [piSessionId],
                cwd: typeof session.metadata?.path === 'string' ? session.metadata.path : undefined,
                machineId: typeof session.metadata?.machineId === 'string' ? session.metadata.machineId : undefined
            })
            const imported = result.results.find((item) => item.piSessionId === piSessionId)
            if (imported?.error) {
                const message = imported.error.code === 'transcript_diverged'
                    ? t('piImport.error.diverged')
                    : imported.error.code === 'session_active'
                        ? t('piImport.error.active')
                        : imported.error.message
                throw new Error(message)
            }
            if (!imported) throw new Error(result.error || t('piImport.failed.body'))

            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.session(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.messages(session.id) }),
                queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            ])
            addToast({
                title: t('piImport.manual.success.title'),
                body: (imported.appended ?? 0) === 0
                    ? t('piImport.manual.success.noNewMessages')
                    : t('piImport.manual.success.body', { n: imported.appended ?? 0 }),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } catch (error) {
            addToast({
                title: t('piImport.manual.failed.title'),
                body: error instanceof Error ? error.message : t('piImport.failed.body'),
                sessionId: session.id,
                url: `/sessions/${session.id}`
            })
        } finally {
            setIsSyncingPi(false)
        }
    }

    const handleMenuToggle = () => {
        if (!menuOpen && menuAnchorRef.current) {
            const rect = menuAnchorRef.current.getBoundingClientRect()
            setMenuAnchorPoint({ x: rect.left + rect.width / 2, y: rect.bottom })
        }
        setMenuOpen((open) => !open)
    }

    // In Telegram, don't render header (Telegram provides its own)
    if (isTelegramApp()) {
        return reopenFeedbackContent
    }

    return (
        <>
            <div className="bg-[var(--app-bg)] pt-[var(--route-safe-area-top,env(safe-area-inset-top))]">
                <div className="mx-auto w-full max-w-content flex items-center gap-2 p-3">
                    {/* Back button */}
                    <button
                        type="button"
                        onClick={props.onBack}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                    >
                        <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="20"
                            height="20"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        >
                            <polyline points="15 18 9 12 15 6" />
                        </svg>
                    </button>

                    {/* Session info - two lines: title and path */}
                    <div className="min-w-0 flex-1">
                        <div className="truncate font-semibold">
                            {title}
                        </div>
                        <SessionLifecycleProgress active={session.active} archiving={isArchiving} reopening={isReopening} />
                        {showMobileMetadata ? (
                            <div className="flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden text-xs text-[var(--app-hint)] sm:hidden">
                                {headerMetadata.agent && agentLabel ? (
                                    <span className="inline-flex shrink-0 items-center gap-1">
                                        <AgentFlavorIcon flavor={session.metadata?.flavor} className="h-3.5 w-3.5 shrink-0 -translate-y-px" />
                                        {agentLabel}
                                    </span>
                                ) : null}
                                {mobileSecondary === 'project' && projectLabel ? <span className="truncate" title={projectPath ?? undefined}>{headerMetadata.showLabels ? `${t('session.item.project')}: ` : ''}{projectLabel}</span> : null}
                                {mobileSecondary === 'model' && modelLabel ? <span className="inline-flex truncate items-center gap-1.5">{headerMetadata.showLabels ? `${t(modelLabel.key)}: ` : ''}{modelLabel.value}{isModelChanging ? <ModelChangingStatus /> : null}</span> : null}
                                {mobileSecondary === 'reasoning' && reasoningLabel ? <span className="truncate">{reasoningLabel}</span> : null}
                                {mobileSecondary === 'machine' && machineLabel ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.item.machine')}: ` : ''}{machineLabel}</span> : null}
                                {mobileSecondary === 'lastActive' && ageLabel ? <span className="truncate" title={ageAbsolute ?? undefined}>{ageLabel}</span> : null}
                                {mobileSecondary === 'updatedAt' && updatedAtLabel ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.header.updatedAt')}: ` : ''}{updatedAtLabel}</span> : null}
                                {mobileSecondary === 'createdAt' && createdAtLabel ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.header.createdAt')}: ` : ''}{createdAtLabel}</span> : null}
                                {mobileSecondary === 'worktree' && worktreeBranch ? <span className="truncate">{headerMetadata.showLabels ? `${t('session.item.worktree')}: ` : ''}{worktreeBranch}</span> : null}
                                {mobileSecondary === 'fastMode' ? <span className="truncate text-[#34C759]">fast</span> : null}
                            </div>
                        ) : null}
                        <div className="hidden flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--app-hint)] sm:flex">
                            {headerMetadata.agent && agentLabel ? (
                                <span className="inline-flex items-center gap-1">
                                    <AgentFlavorIcon flavor={session.metadata?.flavor} className="h-3.5 w-3.5 shrink-0 -translate-y-px" />
                                    {agentLabel}
                                </span>
                            ) : null}
                            {headerMetadata.project && projectLabel ? (
                                <span data-testid="session-header-project" className="max-w-[12rem] truncate" title={projectPath ?? undefined}>
                                    {headerMetadata.showLabels ? `${t('session.item.project')}: ` : ''}{projectLabel}
                                </span>
                            ) : null}
                            {headerMetadata.machine && machineLabel ? (
                                <span data-testid="session-header-machine" className="max-w-[12rem] truncate" title={machineLabel}>
                                    {headerMetadata.showLabels ? `${t('session.item.machine')}: ` : ''}{machineLabel}
                                </span>
                            ) : null}
                            {ageLabel ? (
                                <span data-testid="session-header-age" title={ageAbsolute ?? undefined}>
                                    {ageLabel}
                                </span>
                            ) : null}
                            {headerMetadata.model && modelLabel ? (
                                <span className="inline-flex items-center gap-1.5">
                                    <span>{headerMetadata.showLabels ? `${t(modelLabel.key)}: ` : ''}{modelLabel.value}</span>
                                    {isModelChanging ? <ModelChangingStatus /> : null}
                                </span>
                            ) : null}
                            {headerMetadata.reasoning && reasoningLabel ? (
                                <span data-testid="session-header-reasoning">
                                    {reasoningLabel}
                                </span>
                            ) : null}
                            {headerMetadata.fastMode && showFastBadge ? (
                                <span data-testid="session-header-fast" className="text-[#34C759]">
                                    fast
                                </span>
                            ) : null}
                            {createdAtLabel ? <span>{headerMetadata.showLabels ? `${t('session.header.createdAt')}: ` : ''}{createdAtLabel}</span> : null}
                            {updatedAtLabel ? <span>{headerMetadata.showLabels ? `${t('session.header.updatedAt')}: ` : ''}{updatedAtLabel}</span> : null}
                            {headerMetadata.worktree && worktreeBranch ? (
                                <span>{headerMetadata.showLabels ? `${t('session.item.worktree')}: ` : ''}{worktreeBranch}</span>
                            ) : null}
                        </div>
                    </div>

                    {props.onToggleFiles ? (
                        <button
                            type="button"
                            onClick={props.onToggleFiles}
                            className={headerToggleClass(props.filesActive ?? false)}
                            title={props.filesActive ? t('session.view.returnToChat') : t('session.title')}
                            aria-label={props.filesActive ? t('session.view.returnToChat') : t('session.title')}
                            aria-pressed={props.filesActive ?? false}
                        >
                            <FilesIcon />
                        </button>
                    ) : null}

                    {props.onToggleConciseView ? (
                        <button
                            type="button"
                            onClick={props.onToggleConciseView}
                            className={headerToggleClass(props.conciseViewActive ?? false)}
                            title={props.conciseViewActive ? t('session.conciseView.disable') : t('session.conciseView.enable')}
                            aria-label={props.conciseViewActive ? t('session.conciseView.disable') : t('session.conciseView.enable')}
                            aria-pressed={props.conciseViewActive ?? false}
                        >
                            <ConciseViewIcon />
                        </button>
                    ) : null}

                    {props.onToggleOutline ? (
                        <button
                            type="button"
                            onClick={props.onToggleOutline}
                            className={headerToggleClass(props.outlineActive ?? false)}
                            title={props.outlineActive ? t('session.outline.close') : t('session.outline.open')}
                            aria-label={props.outlineActive ? t('session.outline.close') : t('session.outline.open')}
                            aria-pressed={props.outlineActive ?? false}
                        >
                            <OutlineIcon />
                        </button>
                    ) : null}

                    {props.onToggleTerminal ? (
                        <button
                            type="button"
                            onClick={props.onToggleTerminal}
                            className={headerToggleClass(props.terminalActive ?? false)}
                            title="Terminal"
                            aria-label="Terminal"
                            aria-pressed={props.terminalActive ?? false}
                        >
                            <TerminalIcon />
                        </button>
                    ) : null}

                    {props.readOnly ? (enterReplacementId ? (
                        <EnterReplacementLink sourceId={session.id} targetId={enterReplacementId} linkRef={replacementLinkRef} />
                    ) : null) : <>
                    <NativeAppPromoButton className="hidden split:block" />
                    <button
                        type="button"
                        onClick={handleMenuToggle}
                        onPointerDown={(e) => e.stopPropagation()}
                        ref={menuAnchorRef}
                        aria-haspopup="menu"
                        aria-label={t('session.more')}
                        aria-expanded={menuOpen}
                        aria-controls={menuOpen ? menuId : undefined}
                        className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                        title={t('session.more')}
                    >
                        <MoreVerticalIcon />
                    </button>
                    </>}
                </div>
            </div>

            {reopenFeedbackContent}

            {!props.readOnly && <><SessionActionMenu
                isOpen={menuOpen}
                onClose={() => setMenuOpen(false)}
                onEscape={() => {
                    setMenuOpen(false)
                    menuAnchorRef.current?.focus({ preventScroll: true })
                }}
                sessionId={session.id}
                sessionTitle={title}
                sessionActive={session.active}
                canArchive={session.active || isLiveLifecycleState(session.metadata?.lifecycleState)}
                sessionPinned={Boolean(session.pinned)}
                sessionGlobalPinned={Boolean(session.globalPinned)}
                onRename={() => setRenameOpen(true)}
                onLinkPr={githubPrAwarenessEnabled ? () => setLinkPrOpen(true) : undefined}
                linkedPr={linkedPr}
                readTarget={session}
                onToggleTranslateInput={inputTranslation.visible ? () => void handleToggleTranslateInput() : undefined}
                translateInputEnabled={inputTranslation.enabled}
                onSetPinMode={api ? (mode) => void handleSetPinMode(mode) : undefined}
                onExport={() => setExportOpen(true)}
                onSyncCodex={api && codexSessionId && !session.active ? handleSyncCodex : undefined}
                onSyncPi={api && piSessionId && !session.active ? handleSyncPi : undefined}
                onArchive={() => setArchiveOpen(true)}
                onReopen={!checkingReopenOutcome && props.canReopen === false ? undefined : () => {
                    menuAnchorRef.current?.focus({ preventScroll: true })
                    void handleReopen()
                }}
                lifecycleActionPending={isArchiving || isReopening || isCheckingReopenStatus}
                reopening={isReopening}
                checkingReopenOutcome={checkingReopenOutcome}
                reopenDisabledReason={checkingReopenOutcome ? undefined : props.reopenDisabledReason}
                reopenHint={checkingReopenOutcome ? undefined : props.reopenHint}
                onDelete={() => setDeleteOpen(true)}
                anchorPoint={menuAnchorPoint}
                menuId={menuId}
            />

            <RenameSessionDialog
                isOpen={renameOpen}
                onClose={() => setRenameOpen(false)}
                currentName={title}
                currentTitleLocked={session.metadata?.titleLocked === true}
                sessionId={session.id}
                onRename={renameSession}
                onSuggestTitle={api && props.titleSuggestionAvailable ? suggestSessionTitle : undefined}
                onUpdateSummary={api && props.titleSuggestionAvailable ? updateSessionSummary : undefined}
                isPending={isPending}
            />

            <LinkPrDialog
                isOpen={linkPrOpen}
                onClose={() => setLinkPrOpen(false)}
                currentPrimaryLabel={primaryPrRef ? `${primaryPrRef.repo}#${primaryPrRef.number}` : null}
                onUpsert={upsertExternalRef}
                onRemovePrimary={primaryPrRef ? removePrimaryExternalRef : undefined}
                isPending={isPending}
            />

            <SessionExportDialog
                isOpen={exportOpen}
                onClose={() => setExportOpen(false)}
                sessionId={session.id}
                api={api}
            />

            <ArchiveSessionDialog
                isOpen={archiveOpen}
                onClose={() => setArchiveOpen(false)}
                sessionId={session.id}
                sessionName={title}
                active={session.active}
                onConfirm={archiveSession}
                onReopen={api && props.canReopen !== false && !props.reopenDisabledReason
                    && inactiveSessionCanResume({ ...session, active: false }, session.hasConversationContent ? 1 : 0)
                    ? () => void handleReopen(false) : undefined}
                isPending={isPending}
                isConfirmDisabled={isCheckingReopenStatus}
            />

            <DeleteSessionDialog
                api={api}
                isOpen={deleteOpen}
                sessionId={session.id}
                onClose={() => setDeleteOpen(false)}
                description={
                    scratchlistCount > 0
                        ? `${t('dialog.delete.description', { name: title })} ${t(
                            scratchlistCount === 1
                                ? 'dialog.delete.scratchlist.one'
                                : 'dialog.delete.scratchlist.other',
                            { n: String(scratchlistCount) }
                        )}`
                        : t('dialog.delete.description', { name: title })
                }
                onConfirm={handleDelete}
                isPending={isPending}
            />
            </>}
        </>
    )
}
