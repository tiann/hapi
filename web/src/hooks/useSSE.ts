import { mergeReadState } from '@hapi/protocol'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
    compareSessionSummaries,
    computePendingRequestKinds,
    computePendingRequests,
    computePendingRequestsCount,
    computePendingRequestRefs,
    computePendingRequestsNewestAt,
    computeTodoProgress,
    isObject,
    isSameNativeIdDedupIdentity,
    toSessionSummary,
    toSessionSummaryMetadata
} from '@hapi/protocol'
import { MachinePatchSchema, MachineSchema, SessionPatchSchema, SessionSchema } from '@hapi/protocol/schemas'
import type {
    Machine,
    MachinesResponse,
    Session,
    SessionPatch,
    SessionResponse,
    SessionsResponse,
    SessionSummary,
    SyncEvent
} from '@/types/api'
import { observeSessionDetail } from '@/lib/sessionDetailRead'
import { queryKeys } from '@/lib/query-keys'
import { applyAgyCatalogAnnouncement } from '@/lib/agyCatalogAnnouncement'
import { clearMessageWindow, getMessageWindowState, ingestIncomingMessages, markMessagesConsumed, markMessagesIndeterminate, markMessagesDispatching, markMessagesRequeued, removeOptimisticMessage, updateMessageStatus } from '@/lib/message-window-store'
import {
    applySessionDetailPatch,
    isNewerVersionedPatch,
    isRenderIrrelevantSessionPatch
} from '@/lib/sessionPatch'

// Pure patch-application rules live in @/lib/sessionPatch (React-free, shared
// with the fixture generator); re-exported here so hook consumers and existing
// tests keep their import site. Named imports (not `export … from`) so this
// module can call `isNewerVersionedPatch` on attachedJob list patches.
export { applySessionDetailPatch, isNewerVersionedPatch, isRenderIrrelevantSessionPatch }

type SSESubscription = {
    all?: boolean
    sessionId?: string
    machineId?: string
}

export type SSEScope = 'global' | 'full'

const MESSAGE_STREAM_EVENT_TYPES = new Set<SyncEvent['type']>([
    'message-received',
    'messages-consumed',
    'messages-indeterminate',
    'messages-requeued',
    'message-cancelled',
    'scheduled-matured'
])

export function isGlobalScopedMessageStreamEvent(scope: SSEScope, eventType: SyncEvent['type']): boolean {
    return scope === 'global' && MESSAGE_STREAM_EVENT_TYPES.has(eventType)
}

export function shouldInvalidateSessionListForEvent(scope: SSEScope, eventType: SyncEvent['type']): boolean {
    return scope === 'global' && eventType === 'messages-invalidated'
}

type VisibilityState = 'visible' | 'hidden'

type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

// 60s = two missed heartbeats against the hub's 30s contract, with 2x
// margin remaining before a healthy-but-quiet connection false-positives.
// (Previously 90s; shortened to cut worst-case dead air after a FIN-less
// transport death by a third.)
const HEARTBEAT_STALE_MS = 60_000
// The hub sends a heartbeat every 30s. When a suspended mobile tab returns to
// the foreground, the connection may have been silently killed (no FIN/RST
// ever reaches the browser), so a single missed heartbeat interval is already
// enough to distrust it on resume. The watchdog keeps the longer 90s
// threshold for tabs that stayed visible throughout.
const VISIBILITY_RESUME_STALE_MS = 45_000
// A new EventSource that hasn't opened within this window is likely hung on a
// dead pooled socket (common right after a suspended tab resumes) — abandon
// it and retry on a fresh connection instead of waiting for the watchdog.
const CONNECT_TIMEOUT_MS = 10_000
const HEARTBEAT_WATCHDOG_INTERVAL_MS = 10_000
const RECONNECT_BASE_DELAY_MS = 1_000
const RECONNECT_MAX_DELAY_MS = 30_000
const RECONNECT_JITTER_MS = 500
// A hub that stays unreachable is usually offline for hours, not seconds.
// Retrying every 30s forever costs a full TLS handshake per attempt through
// the relay, so widen the ceiling once the fast retries have clearly failed.
const RECONNECT_SLOW_AFTER_ATTEMPTS = 8
const RECONNECT_SLOW_MAX_DELAY_MS = 300_000
const INVALIDATION_BATCH_MS = 16

function isSessionRecord(value: unknown): value is Session {
    return SessionSchema.safeParse(value).success
}

/**
 * True when the only difference between two summaries is `activeAt`.
 *
 * The CLI keep-alive makes the hub re-broadcast a full session patch about
 * every 10s per active session even when nothing changed, and `activeAt` is
 * the sole field that moves. No component reads `activeAt` - the list shows
 * `updatedAt` but sorts on pins and user input - so storing
 * it costs a new object identity and a full list re-render for nothing.
 */
export function sameSessionSummaryMetadata(
    current: SessionSummary['metadata'],
    next: SessionSummary['metadata']
): boolean {
    if (current === next) {
        return true
    }
    if (current == null || next == null) {
        return current == null && next == null
    }
    return current.name === next.name
        && current.path === next.path
        && current.machineId === next.machineId
        && current.summary?.text === next.summary?.text
        && current.flavor === next.flavor
        && current.agentSessionId === next.agentSessionId
        // The list deduplicates by this identity; its binding or source field
        // can change while the shown id stays the same.
        && isSameNativeIdDedupIdentity(current.nativeIdDedup ?? null, next.nativeIdDedup ?? null)
        && current.lifecycleState === next.lifecycleState
        && current.conversationHistory?.forkCurrent === next.conversationHistory?.forkCurrent
        && current.conversationHistory?.forkAtMessage === next.conversationHistory?.forkAtMessage
        && current.conversationHistory?.rewindToMessage === next.conversationHistory?.rewindToMessage
        && current.worktree?.basePath === next.worktree?.basePath
        && current.worktree?.branch === next.worktree?.branch
        && current.worktree?.name === next.worktree?.name
        && current.worktree?.worktreePath === next.worktree?.worktreePath
        && current.worktree?.createdAt === next.worktree?.createdAt
}

export function isRenderIrrelevantPatch(current: SessionSummary, next: SessionSummary): boolean {
    return current.contentRevision === next.contentRevision
        && current.readState?.version === next.readState?.version
        && current.active === next.active
        && current.thinking === next.thinking
        // `thinking` can stay `true` across the whole queue-to-delivery grace
        // window while only this field moves (#1717 cold-review round 22) —
        // skipping the render here would leave the blocked chip stale.
        && current.thinkingConfirmed === next.thinkingConfirmed
        // Treating a revision-only move as irrelevant would skip writing the
        // patched summary into the cache (#1717 cold-review round 28) — a
        // later, out-of-order patch with a revision in between the two would
        // then compare against the STALE cached revision and win a fight it
        // should have lost, able to drag `thinking` back to a stale value.
        && (current.thinkingRevision ?? 0) === (next.thinkingRevision ?? 0)
        // Same reasoning as the revision check just above (#1717 cold-review
        // round 30): skipping a generation-only move would leave the cache
        // holding a STALE `hubGeneration`, able to mask a later patch's own
        // thinking-revision gate from recognizing a restart it should.
        && current.hubGeneration === next.hubGeneration
        && current.updatedAt === next.updatedAt
        && current.lastUserMessageAt === next.lastUserMessageAt
        && current.backgroundTaskCount === next.backgroundTaskCount
        && current.derivedToolWork === next.derivedToolWork
        && current.attachedJob?.key === next.attachedJob?.key
        && current.attachedJob?.label === next.attachedJob?.label
        && current.attachedJob?.status === next.attachedJob?.status
        && current.attachedJob?.done === next.attachedJob?.done
        && current.attachedJob?.total === next.attachedJob?.total
        && current.attachedJob?.remaining === next.attachedJob?.remaining
        && current.attachedJob?.unit === next.attachedJob?.unit
        && current.attachedJob?.detail === next.attachedJob?.detail
        && current.attachedJob?.heartbeatAt === next.attachedJob?.heartbeatAt
        && current.attachedJob?.startedAt === next.attachedJob?.startedAt
        && (current.attachedJob == null) === (next.attachedJob == null)
        && (current.attachedJobUpdatedAt ?? 0) === (next.attachedJobUpdatedAt ?? 0)
        && current.model === next.model
        && current.modelReasoningEffort === next.modelReasoningEffort
        && current.effort === next.effort
        && current.pendingRequestsCount === next.pendingRequestsCount
        // Structured SSE patches (#897) can move these without touching the
        // keep-alive fields above; omit them and a todos/metadata/agentState
        // patch would be dropped as "activeAt-only" churn.
        && current.todoProgress?.completed === next.todoProgress?.completed
        && current.todoProgress?.total === next.todoProgress?.total
        && (current.todoProgress == null) === (next.todoProgress == null)
        && current.pendingRequestKinds.length === next.pendingRequestKinds.length
        && current.pendingRequestKinds.every((kind, i) => kind === next.pendingRequestKinds[i])
        && current.pendingRequests.length === next.pendingRequests.length
        && current.pendingRequests.every((req, i) => {
            const nextReq = next.pendingRequests[i]
            return req.id === nextReq?.id
                && req.kind === nextReq.kind
                && req.tool === nextReq.tool
        })
        && sameSessionSummaryMetadata(current.metadata, next.metadata)
        && current.metadataVersion === next.metadataVersion
        && current.agentStateVersion === next.agentStateVersion
        && current.todosUpdatedAt === next.todosUpdatedAt
}

function getSessionPatch(value: unknown): SessionPatch | null {
    const parsed = SessionPatchSchema.safeParse(value)
    if (!parsed.success) {
        return null
    }
    return Object.keys(parsed.data).length > 0 ? parsed.data : null
}

function isMachineRecord(value: unknown): value is Machine {
    return MachineSchema.safeParse(value).success
}

function getMachinePatch(value: unknown): { active?: boolean; activeAt?: number; updatedAt?: number } | null {
    const parsed = MachinePatchSchema.safeParse(value)
    if (!parsed.success) {
        return null
    }
    return Object.keys(parsed.data).length > 0 ? parsed.data : null
}

function getVisibilityState(): VisibilityState {
    if (typeof document === 'undefined') {
        return 'hidden'
    }
    return document.visibilityState === 'visible' ? 'visible' : 'hidden'
}

function buildEventsUrl(
    baseUrl: string,
    token: string,
    subscription: SSESubscription,
    visibility: VisibilityState,
    lastEventId: string | null
): string {
    const params = new URLSearchParams()
    params.set('token', token)
    params.set('visibility', visibility)
    if (subscription.all) {
        params.set('all', 'true')
    }
    if (subscription.sessionId) {
        params.set('sessionId', subscription.sessionId)
    }
    if (subscription.machineId) {
        params.set('machineId', subscription.machineId)
    }
    if (lastEventId) {
        params.set('lastEventId', lastEventId)
    }

    const path = `/api/events?${params.toString()}`
    try {
        return new URL(path, baseUrl).toString()
    } catch {
        return path
    }
}

export function useSSE(options: {
    enabled: boolean
    token: string
    baseUrl: string
    subscription?: SSESubscription
    scope?: SSEScope
    hubClock?: import('@/lib/hubClock').HubClock
    onEvent: (event: SyncEvent) => void
    /**
     * Fires on the server's connection-changed handshake. `resumed` is true
     * when the hub replayed everything missed since the last connection, so
     * the caller can skip its full REST resync.
     */
    onConnect?: (info: { resumed: boolean }) => void
    onDisconnect?: (reason: string) => void
    onError?: (error: unknown) => void
    onToast?: (event: ToastEvent) => void
}): { subscriptionId: string | null } {
    const queryClient = useQueryClient()
    const onEventRef = useRef(options.onEvent)
    const onConnectRef = useRef(options.onConnect)
    const onDisconnectRef = useRef(options.onDisconnect)
    const onErrorRef = useRef(options.onError)
    const onToastRef = useRef(options.onToast)
    const eventSourceRef = useRef<EventSource | null>(null)
    const invalidationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const pendingInvalidationsRef = useRef<{
        sessions: boolean
        machines: boolean
        sessionIds: Set<string>
        scratchlistSessionIds: Set<string>
        scratchlistStatus: boolean
    }>({ sessions: false, machines: false, sessionIds: new Set(), scratchlistSessionIds: new Set(), scratchlistStatus: false })
    const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const reconnectAttemptRef = useRef(0)
    // Set when a reconnect was due while the tab was hidden. Hidden tabs do
    // not schedule retries at all - they wait for the tab to come back.
    const reconnectDeferredRef = useRef(false)
    // Last SSE event id seen, keyed by the subscription it belongs to. Sent
    // as ?lastEventId on reconnects of the SAME subscription so the hub can
    // replay the gap instead of the client refetching everything. A cursor
    // from a different subscription (e.g. after a session switch) would make
    // the hub replay against the wrong filter set, hence the key check.
    const lastEventCursorRef = useRef<{ key: string; id: string } | null>(null)
    const lastActivityAtRef = useRef(0)
    const [reconnectNonce, setReconnectNonce] = useState(0)
    const [subscriptionId, setSubscriptionId] = useState<string | null>(null)

    useEffect(() => {
        onEventRef.current = options.onEvent
    }, [options.onEvent])

    useEffect(() => {
        onErrorRef.current = options.onError
    }, [options.onError])

    useEffect(() => {
        onConnectRef.current = options.onConnect
    }, [options.onConnect])

    useEffect(() => {
        onDisconnectRef.current = options.onDisconnect
    }, [options.onDisconnect])

    useEffect(() => {
        onToastRef.current = options.onToast
    }, [options.onToast])

    const subscription = options.subscription ?? {}
    const scope = options.scope ?? 'full'

    const subscriptionKey = useMemo(() => {
        return `${scope}|${subscription.all ? '1' : '0'}|${subscription.sessionId ?? ''}|${subscription.machineId ?? ''}`
    }, [scope, subscription.all, subscription.sessionId, subscription.machineId])

    useEffect(() => {
        if (!options.enabled) {
            eventSourceRef.current?.close()
            eventSourceRef.current = null
            if (invalidationTimerRef.current) {
                clearTimeout(invalidationTimerRef.current)
                invalidationTimerRef.current = null
            }
            pendingInvalidationsRef.current.sessions = false
            pendingInvalidationsRef.current.machines = false
            pendingInvalidationsRef.current.sessionIds.clear()
            pendingInvalidationsRef.current.scratchlistSessionIds.clear()
            pendingInvalidationsRef.current.scratchlistStatus = false
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
                reconnectTimerRef.current = null
            }
            reconnectAttemptRef.current = 0
            reconnectDeferredRef.current = false
            setSubscriptionId(null)
            return
        }

        setSubscriptionId(null)
        const resumeCursor = lastEventCursorRef.current?.key === subscriptionKey
            ? lastEventCursorRef.current.id
            : null
        const url = buildEventsUrl(options.baseUrl, options.token, {
            ...subscription,
            sessionId: subscription.sessionId ?? undefined
        }, getVisibilityState(), resumeCursor)
        const eventSource = new EventSource(url)
        let disconnectNotified = false
        let reconnectRequested = false
        eventSourceRef.current = eventSource
        lastActivityAtRef.current = Date.now()

        const scheduleReconnect = () => {
            // Nobody is looking at a hidden tab, and every retry through the
            // relay costs a TLS handshake. Defer until the tab is visible
            // again; onVisibilityChange reconnects immediately at that point.
            if (getVisibilityState() === 'hidden') {
                reconnectDeferredRef.current = true
                if (reconnectTimerRef.current) {
                    clearTimeout(reconnectTimerRef.current)
                    reconnectTimerRef.current = null
                }
                return
            }

            const attempt = reconnectAttemptRef.current
            const maxDelay = attempt >= RECONNECT_SLOW_AFTER_ATTEMPTS
                ? RECONNECT_SLOW_MAX_DELAY_MS
                : RECONNECT_MAX_DELAY_MS
            // First attempt reconnects immediately (jitter only) — backoff is
            // for repeated failures, not for the initial recovery.
            const exponentialDelay = attempt === 0
                ? 0
                : Math.min(maxDelay, RECONNECT_BASE_DELAY_MS * (2 ** (attempt - 1)))
            const jitter = Math.floor(Math.random() * (RECONNECT_JITTER_MS + 1))
            reconnectAttemptRef.current = attempt + 1
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
            }
            reconnectTimerRef.current = setTimeout(() => {
                reconnectTimerRef.current = null
                setReconnectNonce((value) => value + 1)
            }, exponentialDelay + jitter)
        }

        const notifyDisconnect = (reason: string) => {
            if (disconnectNotified) {
                return
            }
            disconnectNotified = true
            onDisconnectRef.current?.(reason)
        }

        const requestReconnect = (reason: string, force = false) => {
            if (reconnectRequested && !force) {
                return
            }
            reconnectRequested = true
            // A connect-timeout means the hub was merely slow to accept the
            // handshake (proxied entry points can exceed 10s under load).
            // Escalating the backoff ladder for a hub that never reached
            // OPEN converts "slow" into "effectively down" — the retry
            // counter is reserved for connections that actually established
            // and then dropped, where repeated failure genuinely signals
            // degradation. Reset the counter so the next attempt starts
            // fresh with immediate retry.
            if (reason === 'connect-timeout') {
                reconnectAttemptRef.current = 0
            }
            notifyDisconnect(reason)
            eventSource.close()
            if (eventSourceRef.current === eventSource) {
                eventSourceRef.current = null
            }
            setSubscriptionId(null)
            scheduleReconnect()
        }

        const flushInvalidations = () => {
            const pending = pendingInvalidationsRef.current
            if (
                !pending.sessions
                && !pending.machines
                && pending.sessionIds.size === 0
                && pending.scratchlistSessionIds.size === 0
                && !pending.scratchlistStatus
            ) {
                return
            }

            const shouldInvalidateSessions = pending.sessions
            const shouldInvalidateMachines = pending.machines
            const shouldInvalidateScratchlistStatus = pending.scratchlistStatus
            const sessionIds = Array.from(pending.sessionIds)
            const scratchlistSessionIds = Array.from(pending.scratchlistSessionIds)

            pending.sessions = false
            pending.machines = false
            pending.scratchlistStatus = false
            pending.sessionIds.clear()
            pending.scratchlistSessionIds.clear()

            const tasks: Array<Promise<unknown>> = []
            if (shouldInvalidateSessions) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.sessions }))
            }
            for (const sessionId of sessionIds) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }))
            }
            for (const sessionId of scratchlistSessionIds) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.scratchlist(sessionId) }))
            }
            if (shouldInvalidateScratchlistStatus) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.scratchlistSessionIds }))
            }
            if (shouldInvalidateMachines) {
                tasks.push(queryClient.invalidateQueries({ queryKey: queryKeys.machines }))
            }

            if (tasks.length === 0) {
                return
            }
            void Promise.all(tasks).catch(() => {})
        }

        const scheduleInvalidationFlush = () => {
            if (invalidationTimerRef.current) {
                return
            }
            invalidationTimerRef.current = setTimeout(() => {
                invalidationTimerRef.current = null
                flushInvalidations()
            }, INVALIDATION_BATCH_MS)
        }

        const queueSessionListInvalidation = () => {
            pendingInvalidationsRef.current.sessions = true
            scheduleInvalidationFlush()
        }

        const queueSessionDetailInvalidation = (sessionId: string) => {
            pendingInvalidationsRef.current.sessionIds.add(sessionId)
            scheduleInvalidationFlush()
        }

        const queueScratchlistInvalidation = (sessionId: string) => {
            pendingInvalidationsRef.current.scratchlistSessionIds.add(sessionId)
            scheduleInvalidationFlush()
        }

        const queueScratchlistStatusInvalidation = () => {
            pendingInvalidationsRef.current.scratchlistStatus = true
            scheduleInvalidationFlush()
        }

        const queueMachinesInvalidation = () => {
            pendingInvalidationsRef.current.machines = true
            scheduleInvalidationFlush()
        }

        const upsertSessionSummary = (session: Session) => {
            queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
                if (!previous) {
                    return previous
                }

                const existingIndex = previous.sessions.findIndex((item) => item.id === session.id)
                const existing = existingIndex >= 0 ? previous.sessions[existingIndex] : undefined
                // Notify/ack ride full-session snapshots on BOTH the global and
                // session-scoped streams with no delivery ordering between
                // them, so an older snapshot arriving after a newer clear would
                // revive the blocker. Keep whichever side has the higher
                // watermark, exactly as attachedJob does below.
                const incomingNotifyAt = session.notifyUpdatedAt ?? 0
                const existingNotifyAt = existing?.notifyUpdatedAt ?? 0
                const keepExistingNotify = existing !== undefined
                    && existingNotifyAt > incomingNotifyAt
                // See useSessions: pending requests follow agentStateVersion.
                const keepExistingPending = existing !== undefined
                    && (existing.agentStateVersion ?? 0) > (session.agentStateVersion ?? 0)
                // `pendingRequestRefs` ALSO depends on the dismissal set, not
                // only on `agentStateVersion` (#1717 cold-review round 26 —
                // same gap as `reconcileDelayedListSession`, round 25's
                // Minor, in this OTHER path that populates the list: a
                // full-session snapshot can arrive on either SSE stream with
                // no ordering between them). A snapshot captured before a
                // dismissal can omit an overflow request the other stream's
                // dismissal already surfaced, even though the requests
                // themselves (and so `agentStateVersion`) never changed.
                // `pendingRequestRefs`' CONTENT describes the same request
                // set `pendingRequestsCount`/`pendingRequestKinds` do, which
                // move on `agentStateVersion` — gating refs on EITHER
                // staleness signal alone (#1717 bot review) kept EXISTING's
                // refs even when incoming's `agentStateVersion` was
                // strictly newer, describing a request the fresher
                // agentState had already replaced while the rest of the
                // bundle above correctly took the new one. `agentStateVersion`
                // not having gone backwards is the precondition; staleness
                // in either signal is only a reason to prefer existing's
                // refs once that precondition holds.
                const existingAgentStateNotOlder = (existing?.agentStateVersion ?? 0) >= (session.agentStateVersion ?? 0)
                const keepExistingRefs = existing !== undefined
                    && existingAgentStateNotOlder
                    && (keepExistingPending || keepExistingNotify)
                // Same gap as `reconcileDelayedListSession`'s Major (#1717
                // cold-review round 26): a full-session snapshot captured
                // while the agent was still thinking can arrive on one
                // stream after an idle patch already landed on the other,
                // restoring a stale `thinking: true` that hides a genuinely
                // unanswered footer from the attention classifier. Ordered
                // by `thinkingRevision` (monotonic, hub-issued), not
                // `thinkingAt` (#1717 cold-review round 27) — `thinkingAt`
                // is the CLI's own clamped alive-report time, and two
                // transitions landing in the same clamped-to-"now"
                // millisecond can carry an identical value.
                //
                // `thinkingRevision` lives only in the hub's in-memory
                // cache (#1717 bot review) — a restart resets it to 0, but
                // this tab keeps whatever higher value it cached from the
                // previous process. A reported 0 can never actually be
                // stale, so it must win outright rather than lose here.
                //
                // That exception only covers the instant nothing has
                // ticked yet after a restart (#1717 cold-review round 30)
                // — `hubGeneration` catches the rest: a snapshot from a
                // DIFFERENT process than the one `existing` describes makes
                // its cached revision stale regardless of the number.
                const existingThinkingRevision = existing?.thinkingRevision ?? 0
                const incomingThinkingRevision = session.thinkingRevision ?? 0
                const differentHubGeneration = session.hubGeneration !== undefined
                    && existing?.hubGeneration !== undefined
                    && session.hubGeneration !== existing.hubGeneration
                // Within a CONFIRMED same generation, a reported 0 is just
                // a number — trusting it unconditionally would let a
                // genuinely stale, delayed snapshot from EARLIER in this
                // same process roll back a LATER revision already applied
                // (#1717 cold-review round 32). Known-same-generation is
                // strictly more informative than "unknown" and should
                // always defer to the ordinary comparison instead of the
                // restart heuristic.
                const sameHubGeneration = session.hubGeneration !== undefined
                    && existing?.hubGeneration !== undefined
                    && session.hubGeneration === existing.hubGeneration
                const keepExistingThinking = existing !== undefined
                    && !differentHubGeneration
                    && !(incomingThinkingRevision === 0 && !sameHubGeneration)
                    && existingThinkingRevision > incomingThinkingRevision
                const summary = {
                    ...toSessionSummary(session),
                    // `active`/`activeAt` are presence, not thinking state,
                    // but the hub bumps `thinkingRevision` on every path
                    // that touches them too (handleSessionAlive,
                    // handleSessionEnd, expireInactive) — so a snapshot
                    // stale enough to lose the thinking comparison is
                    // stale enough to lose presence too (#1717 cold-review
                    // round 33).
                    ...(keepExistingThinking && existing !== undefined
                        ? { active: existing.active, activeAt: existing.activeAt }
                        : {}),
                    ...(keepExistingThinking && existing !== undefined
                        ? {
                            thinking: existing.thinking,
                            thinkingConfirmed: existing.thinkingConfirmed,
                            thinkingAt: existing.thinkingAt,
                            thinkingRevision: existingThinkingRevision
                        }
                        : {}),
                    ...(keepExistingNotify && existing !== undefined
                        ? {
                            lastNotify: existing.lastNotify ?? null,
                            blockedAck: existing.blockedAck ?? null,
                            notifyUpdatedAt: existingNotifyAt
                        }
                        : {}),
                    ...(keepExistingPending && existing !== undefined
                        ? {
                            pendingRequestsCount: existing.pendingRequestsCount,
                            pendingRequestKinds: existing.pendingRequestKinds,
                            pendingRequests: existing.pendingRequests,
                            pendingRequestsNewestAt: existing.pendingRequestsNewestAt,
                            agentStateVersion: existing.agentStateVersion
                        }
                        : {}),
                    ...(keepExistingRefs && existing !== undefined
                        ? { pendingRequestRefs: existing.pendingRequestRefs }
                        : {}),
                    attachedJob: existing?.attachedJob ?? null,
                    attachedJobUpdatedAt: existing?.attachedJobUpdatedAt ?? 0,
                    contentRevision: Math.max(existing?.contentRevision ?? 0, session.contentRevision ?? 0),
                    readState: mergeReadState(existing?.readState, session.readState),
                    lastUserMessageAt: session.lastUserMessageAt === undefined
                        ? existing?.lastUserMessageAt
                        : Math.max(existing?.lastUserMessageAt ?? 0, session.lastUserMessageAt),
                    futureScheduledMessageCount: existing?.futureScheduledMessageCount ?? 0,
                    nextScheduledAt: existing?.nextScheduledAt ?? null
                }
                const nextSessions = previous.sessions.slice()
                if (existingIndex >= 0) {
                    nextSessions[existingIndex] = summary
                } else {
                    nextSessions.push(summary)
                }
                nextSessions.sort(compareSessionSummaries)
                return { ...previous, sessions: nextSessions }
            })
        }

        const patchSessionSummary = (sessionId: string, patch: SessionPatch): boolean => {
            let patched = false
            queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
                if (!previous) {
                    return previous
                }

                const nextSessions = previous.sessions.slice()
                const index = nextSessions.findIndex((item) => item.id === sessionId)
                if (index < 0) {
                    return previous
                }

                const current = nextSessions[index]
                if (!current) {
                    return previous
                }

                // An incremental patch rides the same two unordered SSE
                // streams a full snapshot does (#1717 cold-review round 27),
                // so a stale `thinking` patch can arrive after a fresher one
                // already landed via the other stream. Ordered by
                // `thinkingRevision` (monotonic, hub-issued), not
                // `thinkingAt` (CLI-reported, clamped — two transitions can
                // land in the same clamped-to-"now" millisecond and carry
                // an identical value). Unlike the other versioned fields
                // below, an absent `thinkingRevision` (older hub) takes the
                // patch unconditionally — today's behaviour, preserved for
                // backward compatibility.
                //
                // `thinkingRevision` lives only in the hub's in-memory
                // cache (#1717 bot review) — a restart resets it to 0, but
                // this tab keeps whatever higher value it cached from the
                // previous process. A reported 0 can never actually be
                // stale, so it is excluded from the "older" check below
                // exactly like the absent case already is.
                //
                // That exception only covers the instant nothing has
                // ticked yet after a restart (#1717 cold-review round 30)
                // — `hubGeneration` catches the rest: a patch from a
                // DIFFERENT process than the one `current` describes makes
                // its cached revision stale regardless of the number.
                const differentHubGeneration = patch.hubGeneration !== undefined
                    && current.hubGeneration !== undefined
                    && patch.hubGeneration !== current.hubGeneration
                // Within a CONFIRMED same generation, a reported 0 is just
                // a number — trusting it unconditionally would let a
                // genuinely stale, delayed patch from EARLIER in this same
                // process roll back a LATER revision already applied
                // (#1717 cold-review round 32). Known-same-generation is
                // strictly more informative than "unknown" and should
                // always defer to the ordinary comparison instead of the
                // restart heuristic.
                const sameHubGeneration = patch.hubGeneration !== undefined
                    && current.hubGeneration !== undefined
                    && patch.hubGeneration === current.hubGeneration
                const keepCurrentThinking = !differentHubGeneration
                    && patch.thinkingRevision !== undefined
                    && !(patch.thinkingRevision === 0 && !sameHubGeneration)
                    && patch.thinkingRevision < (current.thinkingRevision ?? 0)
                const nextSummary: SessionSummary = {
                    ...current,
                    contentRevision: Math.max(current.contentRevision ?? 0, patch.contentRevision ?? 0),
                    readState: mergeReadState(current.readState, patch.readState),
                    // `active`/`activeAt` are presence, not thinking state,
                    // but the hub bumps `thinkingRevision` on every path
                    // that touches them too (handleSessionAlive,
                    // handleSessionEnd, expireInactive) — so a patch stale
                    // enough to lose the thinking comparison is stale
                    // enough to lose presence too (#1717 cold-review
                    // round 33).
                    active: keepCurrentThinking ? current.active : (patch.active ?? current.active),
                    thinking: keepCurrentThinking ? current.thinking : (patch.thinking ?? current.thinking),
                    thinkingConfirmed: keepCurrentThinking
                        ? current.thinkingConfirmed
                        : (patch.thinkingConfirmed ?? current.thinkingConfirmed),
                    thinkingAt: keepCurrentThinking ? current.thinkingAt : (patch.thinkingAt ?? current.thinkingAt),
                    thinkingRevision: keepCurrentThinking
                        ? current.thinkingRevision
                        : (patch.thinkingRevision ?? current.thinkingRevision),
                    hubGeneration: patch.hubGeneration ?? current.hubGeneration,
                    activeAt: keepCurrentThinking ? current.activeAt : (patch.activeAt ?? current.activeAt),
                    // Monotonic: stale versioned-patch replays can carry an
                    // older updatedAt; never move the list clock backward.
                    updatedAt: patch.updatedAt !== undefined
                        ? Math.max(current.updatedAt, patch.updatedAt)
                        : current.updatedAt,
                    lastUserMessageAt: patch.lastUserMessageAt !== undefined
                        ? Math.max(current.lastUserMessageAt ?? 0, patch.lastUserMessageAt)
                        : current.lastUserMessageAt,
                    backgroundTaskCount: Object.prototype.hasOwnProperty.call(patch, 'backgroundTaskCount')
                        ? patch.backgroundTaskCount ?? 0
                        : current.backgroundTaskCount,
                    derivedToolWork: Object.prototype.hasOwnProperty.call(patch, 'derivedToolWork')
                        ? patch.derivedToolWork === true
                        : current.derivedToolWork === true,
                    attachedJob: current.attachedJob ?? null,
                    attachedJobUpdatedAt: current.attachedJobUpdatedAt ?? 0,
                    model: Object.prototype.hasOwnProperty.call(patch, 'model') ? patch.model ?? null : current.model,
                    modelReasoningEffort: Object.prototype.hasOwnProperty.call(patch, 'modelReasoningEffort')
                        ? patch.modelReasoningEffort ?? null
                        : current.modelReasoningEffort,
                    effort: Object.prototype.hasOwnProperty.call(patch, 'effort') ? patch.effort ?? null : current.effort
                }

                // Gate versioned fields against THIS summary's watermarks —
                // not the detail query. Global SSE covers every session;
                // requiring detail would force O(N) /sessions invalidation.
                // teamState is a summary no-op (not rendered on the list).
                if (patch.todos !== undefined && patch.todos.version >= current.todosUpdatedAt) {
                    nextSummary.todoProgress = computeTodoProgress(patch.todos.value)
                    nextSummary.todosUpdatedAt = patch.todos.version
                }
                if (patch.agentState !== undefined && patch.agentState.version >= current.agentStateVersion) {
                    nextSummary.pendingRequestsCount = computePendingRequestsCount(patch.agentState.value)
                    nextSummary.pendingRequestKinds = computePendingRequestKinds(patch.agentState.value)
                    nextSummary.pendingRequests = computePendingRequests(patch.agentState.value, nextSummary.updatedAt)
                    // Recomputed with the rest: `pendingRequests` is capped, so a
                    // stale watermark would keep a prompt that arrived after an
                    // acknowledgement suppressed until the next full refresh.
                    nextSummary.pendingRequestsNewestAt = computePendingRequestsNewestAt(
                        patch.agentState.value,
                        nextSummary.updatedAt
                    )
                    // Recomputed with the rest. Leaving the id list at its
                    // previous value meant a sixth prompt arriving by patch had
                    // no identity, so the classifier saw nothing unacknowledged
                    // beyond the already-dismissed five.
                    // Pass the cached dismissal keys so an overflow request
                    // beyond the 200-ref cap stays visible after it is
                    // dismissed while still pending, matching the REST
                    // projection (#1717 cold-review round 24) — otherwise
                    // this patch path alone reverts to plain oldest-first
                    // truncation and can drop a genuinely unanswered request
                    // off the capped list until the next full refresh.
                    nextSummary.pendingRequestRefs = computePendingRequestRefs(
                        patch.agentState.value,
                        nextSummary.updatedAt,
                        nextSummary.blockedAck?.keys ? new Set(nextSummary.blockedAck.keys) : undefined
                    )
                    nextSummary.agentStateVersion = patch.agentState.version
                }
                if (patch.metadata !== undefined && patch.metadata.version >= current.metadataVersion) {
                    nextSummary.metadata = toSessionSummaryMetadata(patch.metadata.value)
                    nextSummary.metadataVersion = patch.metadata.version
                }
                if (
                    patch.attachedJob !== undefined
                    && isNewerVersionedPatch(
                        patch.attachedJob.version,
                        current.attachedJobUpdatedAt ?? 0
                    )
                ) {
                    nextSummary.attachedJob = patch.attachedJob.value
                    nextSummary.attachedJobUpdatedAt = patch.attachedJob.version
                }

                patched = true
                // The keep-alive patch repeats every field every ~10s per active
                // session, and `activeAt` is the only one that actually moves.
                // Nothing renders `activeAt`, so writing a new object for it just
                // hands React Query a fresh reference and re-renders the list.
                if (isRenderIrrelevantPatch(current, nextSummary)) {
                    return previous
                }
                nextSessions[index] = nextSummary
                nextSessions.sort(compareSessionSummaries)
                return { ...previous, sessions: nextSessions }
            })
            return patched
        }

        const patchSessionDetail = (sessionId: string, patch: SessionPatch): boolean => {
            let patched = false
            queryClient.setQueryData<SessionResponse | undefined>(queryKeys.session(sessionId), (previous) => {
                if (!previous?.session) {
                    return previous
                }
                patched = true
                const nextSession = applySessionDetailPatch(previous.session, patch)
                if (!nextSession) {
                    return previous
                }
                return {
                    ...previous,
                    session: nextSession
                }
            })
            return patched
        }

        const removeSessionSummary = (sessionId: string) => {
            queryClient.setQueryData<SessionsResponse | undefined>(queryKeys.sessions, (previous) => {
                if (!previous) {
                    return previous
                }
                const nextSessions = previous.sessions.filter((item) => item.id !== sessionId)
                if (nextSessions.length === previous.sessions.length) {
                    return previous
                }
                return { ...previous, sessions: nextSessions }
            })
        }

        const upsertMachine = (machine: Machine) => {
            queryClient.setQueryData<MachinesResponse | undefined>(queryKeys.machines, (previous) => {
                if (!previous) {
                    return previous
                }

                const nextMachines = previous.machines.slice()
                const index = nextMachines.findIndex((item) => item.id === machine.id)
                if (!machine.active) {
                    if (index >= 0) {
                        nextMachines.splice(index, 1)
                        return { ...previous, machines: nextMachines }
                    }
                    return previous
                }

                if (index >= 0) {
                    nextMachines[index] = machine
                } else {
                    nextMachines.push(machine)
                }
                return { ...previous, machines: nextMachines }
            })
        }

        const removeMachine = (machineId: string) => {
            queryClient.setQueryData<MachinesResponse | undefined>(queryKeys.machines, (previous) => {
                if (!previous) {
                    return previous
                }
                const nextMachines = previous.machines.filter((item) => item.id !== machineId)
                if (nextMachines.length === previous.machines.length) {
                    return previous
                }
                return { ...previous, machines: nextMachines }
            })
        }

        const handleSyncEvent = (event: SyncEvent) => {
            lastActivityAtRef.current = Date.now()

            if (event.type === 'heartbeat') {
                if (event.data) options.hubClock?.observe(event.data.timestamp)
                return
            }

            if (event.type === 'connection-changed') {
                const data = event.data
                if (data && typeof data === 'object' && 'subscriptionId' in data) {
                    const nextId = (data as { subscriptionId?: unknown }).subscriptionId
                    if (typeof nextId === 'string' && nextId.length > 0) {
                        setSubscriptionId(nextId)
                    }
                }
                // The connect callback fires here, not on EventSource open:
                // only the server handshake knows whether the gap was replayed
                // (`resume: 'ok'`) or the caller must resync. Older hubs omit
                // the field, which safely reads as a full resync.
                const resumed = data && typeof data === 'object'
                    && (data as { resume?: unknown }).resume === 'ok'
                onConnectRef.current?.({ resumed: Boolean(resumed) })
            }

            if (event.type === 'toast') {
                onToastRef.current?.(event)
                return
            }

            if (shouldInvalidateSessionListForEvent(scope, event.type)) {
                queueSessionListInvalidation()
            }

            if (scope === 'global' && MESSAGE_STREAM_EVENT_TYPES.has(event.type)) {
                if (event.type === 'message-received' && event.message.scheduledAt != null) {
                    queueSessionListInvalidation()
                }
                if (
                    event.type === 'message-cancelled'
                    || event.type === 'messages-consumed'
                    || event.type === 'messages-indeterminate'
                    || event.type === 'messages-requeued'
                    || event.type === 'scheduled-matured'
                ) {
                    queueSessionListInvalidation()
                }
                // The global `all` subscription also receives message-stream events.
                // Session-scoped SSE normally drives the message window, but during
                // reconnect gaps or while another session is selected, only the global
                // connection may be alive — still clear the queued bar / optimistic rows.
                if (event.type === 'messages-consumed') {
                    markMessagesConsumed(event.sessionId, event.localIds, event.invokedAt, event.steered)
                }
                if (event.type === 'messages-indeterminate') {
                    event.dispatching
                        ? markMessagesDispatching(event.sessionId, event.localIds)
                        : markMessagesIndeterminate(event.sessionId, event.localIds)
                }
                if (event.type === 'messages-requeued') {
                    markMessagesRequeued(event.sessionId, event.localIds)
                }
                if (event.type === 'message-cancelled') {
                    removeOptimisticMessage(event.sessionId, event.messageId)
                }
                // Failover ingestion: the global `all` subscription receives
                // message-received for every session. When this event targets
                // the session this hook is scoped to (the one the user has
                // open), the session-scoped connection normally drives the
                // live window. But if that connection is dark (reconnect gap,
                // independent failure), ingest here too — mergeIntoWindow's
                // position-cursor dedup makes double delivery from both
                // connections a no-op, so this only fills the gap, never
                // duplicates.
                if (event.type === 'message-received' && subscription?.sessionId === event.sessionId) {
                    ingestIncomingMessages(event.sessionId, [event.message])
                }
                onEventRef.current(event)
                return
            }

            if (event.type === 'messages-consumed') {
                markMessagesConsumed(event.sessionId, event.localIds, event.invokedAt, event.steered)
            }

            if (event.type === 'messages-indeterminate') {
                event.dispatching
                        ? markMessagesDispatching(event.sessionId, event.localIds)
                        : markMessagesIndeterminate(event.sessionId, event.localIds)
            }

            if (event.type === 'messages-requeued') {
                markMessagesRequeued(event.sessionId, event.localIds)
            }

            if (event.type === 'message-cancelled') {
                // Remove the cancelled message from the store. If the local
                // optimistic removal already cleared it, this is a no-op.
                removeOptimisticMessage(event.sessionId, event.messageId)
            }

            if (event.type === 'message-received') {
                ingestIncomingMessages(event.sessionId, [event.message])
            }

            if (event.type === 'session-added' || event.type === 'session-updated' || event.type === 'session-removed') {
                if (event.type === 'session-removed') {
                    removeSessionSummary(event.sessionId)
                    void queryClient.removeQueries({ queryKey: queryKeys.session(event.sessionId) })
                    clearMessageWindow(event.sessionId)
                    queueScratchlistStatusInvalidation()
                } else if (isSessionRecord(event.data) && event.data.id === event.sessionId) {
                    const incoming = event.data
                    observeSessionDetail(queryClient, event.sessionId, incoming)
                    queryClient.setQueryData<SessionResponse>(queryKeys.session(event.sessionId), previous => ({ session: {
                        ...incoming,
                        contentRevision: Math.max(previous?.session.contentRevision ?? 0, incoming.contentRevision ?? 0),
                        readState: mergeReadState(previous?.session.readState, incoming.readState)
                    } }))
                    upsertSessionSummary(event.data)
                    if (event.type === 'session-added') {
                        queueScratchlistStatusInvalidation()
                    }
                } else {
                    const patch = getSessionPatch(event.data)
                    if (patch) {
                        observeSessionDetail(queryClient, event.sessionId, patch)
                        const detailPatched = patchSessionDetail(event.sessionId, patch)
                        const summaryPatched = patchSessionSummary(event.sessionId, patch)

                        if (!detailPatched) {
                            queueSessionDetailInvalidation(event.sessionId)
                        }
                        if (!summaryPatched) {
                            queueSessionListInvalidation()
                        }
                        // tiann/hapi#893: piggybacked scratchlist token.
                        // The patch itself does not carry the entries -
                        // the timestamp is the change-detection signal,
                        // which triggers the dedicated query refetch.
                        if (Object.prototype.hasOwnProperty.call(patch, 'scratchlistUpdatedAt')) {
                            queueScratchlistInvalidation(event.sessionId)
                            queueScratchlistStatusInvalidation()
                        }
                    } else {
                        queueSessionDetailInvalidation(event.sessionId)
                        queueSessionListInvalidation()
                    }
                }
            }

            if (event.type === 'machine-agy-models-updated') {
                void applyAgyCatalogAnnouncement(queryClient, event.machineId)
            }

            if (event.type === 'machine-updated') {
                if (isMachineRecord(event.data)) {
                    upsertMachine(event.data)
                } else if (event.data === null) {
                    removeMachine(event.machineId)
                } else {
                    const patch = getMachinePatch(event.data)
                    if (patch?.active === false) {
                        removeMachine(event.machineId)
                    } else {
                        queueMachinesInvalidation()
                    }
                }
                if (event.data === undefined) {
                    queueMachinesInvalidation()
                }
            }

            onEventRef.current(event)
        }

        const handleMessage = (message: MessageEvent<string>) => {
            if (typeof message.data !== 'string') {
                return
            }

            let parsed: unknown
            try {
                parsed = JSON.parse(message.data)
            } catch {
                return
            }

            if (!isObject(parsed)) {
                return
            }
            if (typeof parsed.type !== 'string') {
                return
            }

            handleSyncEvent(parsed as SyncEvent)

            // Track the hub's replay cursor - after handling, so a throwing
            // handler leaves the cursor behind the event and the hub replays
            // it on the next reconnect (at-least-once). EventSource keeps
            // lastEventId sticky across frames, so heartbeats (no id field)
            // simply repeat the previous cursor.
            if (message.lastEventId) {
                lastEventCursorRef.current = { key: subscriptionKey, id: message.lastEventId }
            }
        }

        eventSource.onmessage = handleMessage
        // A connection attempt that never reaches OPEN within CONNECT_TIMEOUT_MS
        // is likely hung on a dead pooled socket (common right after a
        // suspended mobile tab resumes). Abandon it and retry on a fresh
        // connection. force bypasses the one-shot reconnectRequested guard: a
        // hung attempt is a new attempt cycle, not a duplicate of the previous
        // reconnect request.
        const connectDeadlineTimer = setTimeout(() => {
            if (eventSourceRef.current !== eventSource) {
                return
            }
            if (eventSource.readyState === EventSource.OPEN) {
                return
            }
            requestReconnect('connect-timeout', true)
        }, CONNECT_TIMEOUT_MS)

        eventSource.onopen = () => {
            clearTimeout(connectDeadlineTimer)
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
                reconnectTimerRef.current = null
            }
            reconnectAttemptRef.current = 0
            reconnectDeferredRef.current = false
            disconnectNotified = false
            lastActivityAtRef.current = Date.now()
            // onConnect intentionally does NOT fire here: it fires on the
            // connection-changed handshake, which carries the resume verdict.
        }
        eventSource.onerror = (error) => {
            onErrorRef.current?.(error)
            if (eventSource.readyState === EventSource.CLOSED) {
                requestReconnect('closed')
                return
            }
            // CONNECTING means the browser would keep retrying natively - at
            // its own few-second interval, with the original (stale) URL, and
            // regardless of tab visibility. Take the source down and route the
            // retry through our scheduler so hidden-tab deferral and the slow
            // backoff actually govern every reconnect path.
            requestReconnect('transport-error')
        }

        const watchdogTimer = setInterval(() => {
            if (eventSourceRef.current !== eventSource) {
                return
            }
            if (getVisibilityState() === 'hidden') {
                return
            }
            if (Date.now() - lastActivityAtRef.current < HEARTBEAT_STALE_MS) {
                return
            }
            requestReconnect('heartbeat-timeout')
        }, HEARTBEAT_WATCHDOG_INTERVAL_MS)

        // When the tab becomes visible again, check immediately whether the
        // SSE connection went stale while hidden (the watchdog skips checks
        // for hidden tabs). Uses the tighter VISIBILITY_RESUME_STALE_MS
        // threshold: a device suspend can kill the connection without the
        // browser ever noticing, so a missed heartbeat interval at resume
        // already warrants a proactive reconnect.
        const onVisibilityChange = () => {
            if (getVisibilityState() !== 'visible') return
            // A retry fell due while the tab was hidden and was deliberately
            // not scheduled. Run it now, before the identity guard below:
            // requestReconnect has already cleared eventSourceRef.
            if (reconnectDeferredRef.current) {
                reconnectDeferredRef.current = false
                setReconnectNonce((value) => value + 1)
                return
            }
            if (eventSourceRef.current !== eventSource) return
            if (Date.now() - lastActivityAtRef.current >= VISIBILITY_RESUME_STALE_MS) {
                // Belt-and-suspenders freshness floor: the SSE reconnect takes
                // a full TLS handshake + subscription round-trip. In parallel,
                // invalidate the active queries so React Query refetches from
                // REST immediately — the UI converges via whichever path
                // delivers first.
                try {
                    void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                } catch { /* mock/test environments */ }
                try {
                    void queryClient.invalidateQueries({ queryKey: queryKeys.machines })
                } catch { /* mock/test environments */ }
                requestReconnect('visibility-recovery')
            }
        }
        document.addEventListener('visibilitychange', onVisibilityChange)

        return () => {
            clearInterval(watchdogTimer)
            clearTimeout(connectDeadlineTimer)
            document.removeEventListener('visibilitychange', onVisibilityChange)
            if (invalidationTimerRef.current) {
                clearTimeout(invalidationTimerRef.current)
                invalidationTimerRef.current = null
            }
            pendingInvalidationsRef.current.sessions = false
            pendingInvalidationsRef.current.machines = false
            pendingInvalidationsRef.current.sessionIds.clear()
            pendingInvalidationsRef.current.scratchlistSessionIds.clear()
            pendingInvalidationsRef.current.scratchlistStatus = false
            if (reconnectTimerRef.current) {
                clearTimeout(reconnectTimerRef.current)
                reconnectTimerRef.current = null
            }
            eventSource.close()
            if (eventSourceRef.current === eventSource) {
                eventSourceRef.current = null
            }
            setSubscriptionId(null)
        }
    }, [options.baseUrl, options.enabled, options.scope, options.token, options.hubClock, scope, subscriptionKey, queryClient, reconnectNonce])

    return { subscriptionId }
}
