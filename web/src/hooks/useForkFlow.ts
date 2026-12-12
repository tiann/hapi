import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, type ApiClient } from '@/api/client'
import { buildForkPreviewView, type ForkPreviewView } from '@/lib/forkPreview'
import { useTranslation } from '@/lib/use-translation'
import type { ForkBoundary, ForkPreviewResponse } from '@hapi/protocol/forkBoundary'

/** Live session facts the fork flow needs; a superset is fine. */
export type ForkFlowSession = {
    id: string
    thinking: boolean
}

export type ForkPreviewIntent = 'current' | 'message' | 'rewind'

export type ForkFlowState = {
    intent: ForkPreviewIntent
    messageLocalId?: string
    response: ForkPreviewResponse
    view: ForkPreviewView
}

export type ForkFlow = {
    /** True while the flow holds the UI (loading, preview, error or legacy). */
    flowOpen: boolean
    /** Ready preview state; null while closed, loading or errored. */
    preview: ForkFlowState | null
    /** True while a preview request is in flight. */
    loading: boolean
    /** True while the legacy confirm's fork/rewind RPC is in flight. */
    confirming: boolean
    /** Preview failure message; the dialog stays open and shows it. */
    errorMessage: string | null
    /** The intent whose preview produced errorMessage, for the dialog title. */
    errorIntent: ForkPreviewIntent | null
    /** True when the failure was a connect-level error (no hub answer), so a
     * retry is meaningful; hub rejections leave it false. */
    errorWasConnectFailure: boolean
    /** True when the hub has no preview endpoint: render the legacy confirm. */
    legacyFallback: boolean
    /** The request to re-run through the legacy confirm dialog. */
    legacyRequest: { intent: ForkPreviewIntent; messageLocalId?: string } | null
    /** True when the last confirm was refused as boundary_moved and the
     * preview has been refreshed for a re-confirmation. */
    stale: boolean
    openFork: (messageLocalId?: string) => void
    openRewind: (messageLocalId: string) => void
    closePreview: () => void
    confirmPreview: () => Promise<void>
    /** Legacy confirm for the 404 fallback path (old hub, no preview route). */
    confirmLegacy: () => Promise<void>
    /** Re-run the request that produced the current error dialog. */
    retryPreview: () => void
}

type UseForkFlowOptions = {
    session: ForkFlowSession
    api: ApiClient
    /** Called with the child session id after a confirmed fork. */
    onForked: (childSessionId: string) => void
    /** Called with the boundary localId after a confirmed rewind. */
    onRewound?: (messageLocalId: string) => void | Promise<void>
    /** The runner can only fork at this boundary instead of rewinding. */
    onRewindForkSafeFallback?: (messageLocalId: string) => void
    /**
     * DSH historical-only fork: the flow has no token-less legacy confirm, so
     * a 404 from the hub (no preview/fork route, or the session is gone)
     * closes the dialog and hides the entry instead of falling back.
     */
    historicalOnly?: boolean
    /** Fired once when [historicalOnly] hit a 404; the caller hides the entry. */
    onFeatureUnavailable?: () => void
}

export function apiErrorText(error: unknown, fallback: string): string {
    if (error instanceof ApiError && error.body) {
        try {
            const parsed = JSON.parse(error.body) as { error?: unknown }
            if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error
        } catch {
            // Fall through to the generic message.
        }
    }
    if (error instanceof Error && error.message) return error.message
    return fallback
}

/**
 * 409 refusals an older hub answers a DSH historical fork with: those hubs
 * already ship the `/fork-preview` and `/fork` routes but not the DSH branch,
 * so an active DSH session gets the codex-only message-fork guard and an
 * archived one the codex-only inactive-fork guard. Matched exactly — a hub
 * that has the DSH branch never answers a DSH session with them, and every
 * other 409 (boundary_moved, runner offline, busy) must stay visible.
 */
const DSH_HISTORICAL_FORK_UNAVAILABLE_REFUSALS: readonly string[] = [
    'Historical fork is not supported for this session',
    'Inactive fork requires a Codex session with native history and a machine binding',
]

/** True when the hub's 409 says this hub has no DSH historical fork at all. */
export function isDshHistoricalForkUnavailableRejection(error: unknown): boolean {
    if (!(error instanceof ApiError) || error.status !== 409) return false
    const text = apiErrorText(error, '')
    return DSH_HISTORICAL_FORK_UNAVAILABLE_REFUSALS.some((message) => text === message)
}

/**
 * One fork/rewind flow for the session chat and the session list: ask the hub
 * for a preview, show it, and confirm with the boundary token. A 409
 * boundary_moved refreshes the preview in place and demands a re-confirm; a
 * 404 (older hub) falls back to the legacy confirm dialog.
 */
export function useForkFlow(options: UseForkFlowOptions): ForkFlow {
    const { api, onForked, onRewound, onRewindForkSafeFallback } = options
    const { t } = useTranslation()
    const historicalOnly = options.historicalOnly === true
    const onFeatureUnavailableRef = useRef(options.onFeatureUnavailable)
    onFeatureUnavailableRef.current = options.onFeatureUnavailable
    const [state, setState] = useState<ForkFlowState | null>(null)
    const [loading, setLoading] = useState(false)
    const [confirming, setConfirming] = useState(false)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const [errorWasConnectFailure, setErrorWasConnectFailure] = useState(false)
    const [errorIntent, setErrorIntent] = useState<ForkPreviewIntent | null>(null)
    const [legacyRequest, setLegacyRequest] = useState<ForkFlow['legacyRequest']>(null)
    const [stale, setStale] = useState(false)
    const lastFailedRequestRef = useRef<ForkFlow['legacyRequest']>(null)
    const pendingRequestRef = useRef<ForkFlow['legacyRequest']>(null)
    const confirmingRef = useRef(false)
    const requestSeq = useRef(0)
    const sessionRef = useRef(options.session)
    sessionRef.current = options.session
    const stateRef = useRef(state)
    stateRef.current = state

    const closePreview = useCallback(() => {
        requestSeq.current += 1
        pendingRequestRef.current = null
        setState(null)
        setLoading(false)
        setErrorMessage(null)
        setErrorWasConnectFailure(false)
        setErrorIntent(null)
        setLegacyRequest(null)
        setStale(false)
        lastFailedRequestRef.current = null
    }, [])

    const fetchPreview = useCallback(async (intent: ForkPreviewIntent, messageLocalId?: string) => {
        const seq = ++requestSeq.current
        pendingRequestRef.current = { intent, messageLocalId }
        setLoading(true)
        setErrorMessage(null)
        setErrorWasConnectFailure(false)
        setErrorIntent(null)
        try {
            const response = await api.forkPreview(sessionRef.current.id, intent, messageLocalId)
            if (seq !== requestSeq.current) return
            pendingRequestRef.current = null
            lastFailedRequestRef.current = null
            setState({ intent, messageLocalId, response, view: buildForkPreviewView(response) })
        } catch (error) {
            if (seq !== requestSeq.current) return
            pendingRequestRef.current = null
            if (error instanceof ApiError && error.status === 404) {
                if (historicalOnly) {
                    // DSH historical fork has no legacy token-less confirm:
                    // an older hub (or a session the hub no longer knows)
                    // gets the flow closed and the entry hidden for this
                    // session visit, not a confirm that cannot succeed.
                    setState(null)
                    onFeatureUnavailableRef.current?.()
                    return
                }
                // Older hub without the preview route: keep the requested
                // boundary for the legacy confirm dialog.
                setLegacyRequest({ intent, messageLocalId })
                setState(null)
                return
            }
            if (historicalOnly && isDshHistoricalForkUnavailableRejection(error)) {
                // An older hub that already has the routes but not the DSH
                // branch answers these two exact 409s: same treatment as the
                // 404 — the entry was a false positive on that hub.
                setState(null)
                onFeatureUnavailableRef.current?.()
                return
            }
            // Drop the previous preview so the error dialog is not masked by
            // the outdated boundary still being mounted.
            setState(null)
            // Connect-level failures (no hub answer) are retryable; hub
            // rejections answer with an ApiError and stay dismiss-only.
            setErrorWasConnectFailure(!(error instanceof ApiError))
            setErrorIntent(intent)
            lastFailedRequestRef.current = { intent, messageLocalId }
            setErrorMessage(apiErrorText(error, t('dialog.error.default')))
        } finally {
            if (seq === requestSeq.current) {
                pendingRequestRef.current = null
                setLoading(false)
            }
        }
    }, [api, historicalOnly, t])

    const openFork = useCallback((messageLocalId?: string) => {
        setStale(false)
        void fetchPreview(messageLocalId ? 'message' : 'current', messageLocalId)
    }, [fetchPreview])

    const openRewind = useCallback((messageLocalId: string) => {
        setStale(false)
        void fetchPreview('rewind', messageLocalId)
    }, [fetchPreview])

    const confirmLegacy = useCallback(async () => {
        // Older hub: no preview route exists, so re-derive the fork mode
        // client-side exactly like the pre-preview confirm dialog did.
        const request = legacyRequest ?? { intent: 'current' as const, messageLocalId: state?.messageLocalId }
        const target = sessionRef.current
        confirmingRef.current = true
        setConfirming(true)
        try {
            if (request.intent === 'rewind') {
                try {
                    await api.rewindConversation(target.id, request.messageLocalId!)
                } catch (error) {
                    // Mirror the preview confirm: an ambiguous native boundary
                    // that is fork-safe offers the fork-at-boundary fallback
                    // instead of failing the rewind.
                    if (error instanceof ApiError && error.code === 'ambiguous_native_boundary_fork_safe') {
                        closePreview()
                        onRewindForkSafeFallback?.(request.messageLocalId!)
                        return
                    }
                    throw error
                }
                closePreview()
                await onRewound?.(request.messageLocalId!)
                return
            }
            // The full hub Session nests the capability under
            // metadata.capabilities; the list's SessionSummary flattens it
            // onto metadata (shared/sessionSummary.ts). The 404 legacy
            // fallback can come from either surface, so accept both shapes.
            const metadata = (target as unknown as {
                metadata?: {
                    capabilities?: { conversationHistory?: { forkLatestCompleted?: boolean } }
                    conversationHistory?: { forkLatestCompleted?: boolean }
                }
            })?.metadata
            const supportsCompletedFork = metadata?.capabilities?.conversationHistory?.forkLatestCompleted === true
                || metadata?.conversationHistory?.forkLatestCompleted === true
            const result = !request.messageLocalId && target.thinking && supportsCompletedFork
                ? await api.forkConversation(target.id, undefined, true)
                : await api.forkConversation(target.id, request.messageLocalId)
            closePreview()
            onForked(result.sessionId)
        } finally {
            confirmingRef.current = false
            setConfirming(false)
        }
    }, [api, closePreview, legacyRequest, onForked, onRewindForkSafeFallback, onRewound, state])

    const confirmPreview = useCallback(async () => {
        const current = stateRef.current
        if (!current) return
        const { intent, messageLocalId, response } = current
        const boundary: ForkBoundary = response.boundary
        confirmingRef.current = true
        setConfirming(true)
        try {
            if (intent === 'rewind') {
                await api.rewindConversation(sessionRef.current.id, messageLocalId!, boundary)
                closePreview()
                await onRewound?.(messageLocalId!)
                return
            }
            const message = intent === 'message' ? messageLocalId : undefined
            const latestCompleted = response.mode === 'latestCompleted'
            const result = await api.forkConversation(sessionRef.current.id, message, latestCompleted, boundary)
            closePreview()
            onForked(result.sessionId)
        } catch (error) {
            if (error instanceof ApiError && error.code === 'boundary_moved') {
                // The source moved since the preview: refresh in place and ask
                // for a fresh confirmation instead of closing the dialog.
                setStale(true)
                // Release the confirm lock before the re-preview: the refresh
                // must behave like any other in-flight preview, whose thinking
                // edges re-issue it.
                confirmingRef.current = false
                setConfirming(false)
                await fetchPreview(intent, messageLocalId)
                return
            }
            if (intent === 'rewind' && error instanceof ApiError
                && error.code === 'ambiguous_native_boundary_fork_safe') {
                closePreview()
                onRewindForkSafeFallback?.(messageLocalId!)
                return
            }
            if (historicalOnly && (error instanceof ApiError && error.status === 404
                || isDshHistoricalForkUnavailableRejection(error))) {
                // The preview answered but the fork route is gone (hub changed
                // underneath, or the session was removed), or this hub never
                // had the DSH branch: same rule as the preview 404 — close
                // the flow and hide the entry.
                closePreview()
                onFeatureUnavailableRef.current?.()
                return
            }
            throw error
        } finally {
            confirmingRef.current = false
            setConfirming(false)
        }
    }, [api, closePreview, fetchPreview, historicalOnly, onForked, onRewindForkSafeFallback, onRewound])

    // The hub resolves the mode from the live session. Re-answer the preview
    // while the dialog is open when the source starts or stops running, so the
    // shown boundary never outlives the state it was computed from. The
    // in-flight request is tracked in a ref so an edge that lands before the
    // answer still re-issues it, and a confirm in flight is left alone.
    const thinking = options.session.thinking
    const lastThinkingRef = useRef(thinking)
    useEffect(() => {
        const wasThinking = lastThinkingRef.current
        lastThinkingRef.current = thinking
        if (wasThinking === thinking) return
        if (confirmingRef.current) return
        const current = stateRef.current
        const pending = pendingRequestRef.current
        if (!current && !pending && !loading) return
        const intent = current?.intent ?? pending?.intent ?? legacyRequest?.intent
        if (!intent) return
        void fetchPreview(intent, current?.messageLocalId ?? pending?.messageLocalId ?? legacyRequest?.messageLocalId)
    }, [fetchPreview, legacyRequest, loading, thinking])

    return {
        flowOpen: state !== null || loading || errorMessage !== null || legacyRequest !== null,
        preview: state,
        loading,
        confirming,
        errorMessage,
        errorIntent,
        errorWasConnectFailure,
        legacyFallback: legacyRequest !== null,
        legacyRequest,
        stale,
        openFork,
        openRewind,
        closePreview,
        confirmPreview,
        confirmLegacy,
        retryPreview: () => {
            const request = lastFailedRequestRef.current
            if (request) void fetchPreview(request.intent, request.messageLocalId)
        }
    }
}