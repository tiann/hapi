import { useState, useSyncExternalStore } from 'react'
import { MutationObserver, useMutation, useQueryClient } from '@tanstack/react-query'
import { isLiveLifecycleState } from '@hapi/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionsResponse, SessionSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { useAddToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { summarizeGroupDissolve } from '@/lib/sessionGroups'
import { sessionArchiveMutationKey } from '@/hooks/mutations/useSessionActions'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'

// Same liveness the hub archive route accepts, including hub-persisted
// unconfirmed Runner archive cleanup so no client skips a pending retry.
export function isArchivable(session: SessionSummary): boolean {
    return session.active
        || isLiveLifecycleState(session.metadata?.lifecycleState)
        || session.metadata?.archiveCleanupUnconfirmed === true
}

function isGroupMembershipChangedError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 409 && error.code === 'group-membership-changed'
}

function isSessionReopenedError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 409 && error.code === 'session-reopened'
}

/**
 * Whether a target was included solely to finish archived Runner cleanup
 * rather than to stop an active/live session. Cleanup-only targets send
 * `cleanupOnly: true` so the hub rejects them with 409 `session-reopened` if
 * another client reopens the session in place.
 */
function isCleanupOnlyTarget(session: SessionSummary): boolean {
    return !session.active && !isLiveLifecycleState(session.metadata?.lifecycleState)
}

type DissolveTarget = {
    id: string
    cleanupOnly: boolean
}

/**
 * Transient client-side dissolve archive state plus read/clear compatibility
 * for pre-upgrade `hapi.dissolve-unconfirmed.v1:<scope>` browser records.
 *
 * Durable cleanup retry state lives on the hub (`metadata.archiveCleanupUnconfirmed`,
 * checked via `isArchivable`), so clients do not persist new retry keys in
 * `localStorage`: in-memory maps track requests currently in flight and failed
 * retries against hubs that predate the hub marker, while any pre-upgrade
 * legacy map in `localStorage` is flattened by session ID and cleared on
 * confirmed archive success.
 */
const UNCONFIRMED_STORAGE_PREFIX = 'hapi.dissolve-unconfirmed.v1:'
const EMPTY_IDS: ReadonlySet<string> = new Set()

type CachedLegacyScope = {
    legacyRaw: string | null
    ids: ReadonlySet<string>
}

type FallbackRetryEntry = {
    token: number
    baseMetadataVersion: number
    baseHadConfirmedCleanup: boolean
}

/** Transient in-flight dissolve attempts per scope (`sessionId -> active tokens`). */
const inFlightByScope = new Map<string, Map<string, Set<number>>>()
/** Transient failed-retry fallback per scope (`sessionId -> latest retry`) for pre-marker hubs. */
const fallbackRetriesByScope = new Map<string, Map<string, FallbackRetryEntry>>()
const cachedLegacyByScope = new Map<string, CachedLegacyScope>()
const unconfirmedListeners = new Set<() => void>()
let nextAttemptToken = 1
let storageListenerAttached = false

function legacyStorageKey(scope: string): string {
    return UNCONFIRMED_STORAGE_PREFIX + scope
}

function notifyUnconfirmedChange(): void {
    for (const listener of unconfirmedListeners) {
        listener()
    }
}

function handleStorageEvent(event: StorageEvent): void {
    if (event.key === null) {
        cachedLegacyByScope.clear()
        notifyUnconfirmedChange()
        return
    }
    if (!event.key.startsWith(UNCONFIRMED_STORAGE_PREFIX)) return
    cachedLegacyByScope.delete(event.key.slice(UNCONFIRMED_STORAGE_PREFIX.length))
    notifyUnconfirmedChange()
}

function syncStorageListener(): void {
    if (typeof window === 'undefined') return
    const shouldAttach = unconfirmedListeners.size > 0
    if (shouldAttach && !storageListenerAttached) {
        cachedLegacyByScope.clear()
        window.addEventListener('storage', handleStorageEvent)
        storageListenerAttached = true
    } else if (!shouldAttach && storageListenerAttached) {
        window.removeEventListener('storage', handleStorageEvent)
        storageListenerAttached = false
        cachedLegacyByScope.clear()
    }
}

function subscribeUnconfirmedChange(listener: () => void): () => void {
    unconfirmedListeners.add(listener)
    syncStorageListener()
    return () => {
        unconfirmedListeners.delete(listener)
        syncStorageListener()
    }
}

function parseLegacyBuckets(raw: string | null): Record<string, string[]> {
    if (!raw) return {}
    try {
        const stored: unknown = JSON.parse(raw)
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
        const result: Record<string, string[]> = {}
        for (const [leaderId, ids] of Object.entries(stored as Record<string, unknown>)) {
            if (!Array.isArray(ids)) continue
            const valid = ids.filter((id): id is string => typeof id === 'string')
            if (valid.length > 0) result[leaderId] = valid
        }
        return result
    } catch { return {} }
}

function readLegacyIds(scope: string | null): ReadonlySet<string> {
    if (!scope) return EMPTY_IDS
    let legacyRaw: string | null
    try {
        legacyRaw = localStorage.getItem(legacyStorageKey(scope))
    } catch {
        return EMPTY_IDS
    }
    const useCache = storageListenerAttached
    const cached = useCache ? cachedLegacyByScope.get(scope) : undefined
    if (cached && cached.legacyRaw === legacyRaw) {
        return cached.ids
    }
    const legacy = parseLegacyBuckets(legacyRaw)
    const ids = new Set<string>()
    for (const bucket of Object.values(legacy)) {
        for (const id of bucket) ids.add(id)
    }
    const result: ReadonlySet<string> = ids.size > 0 ? ids : EMPTY_IDS
    if (useCache) {
        cachedLegacyByScope.set(scope, { legacyRaw, ids: result })
    }
    return result
}

function readAllUnconfirmedIds(scope: string | null): ReadonlySet<string> {
    const scopeKey = scope ?? ''
    const inFlight = inFlightByScope.get(scopeKey)
    const fallback = fallbackRetriesByScope.get(scopeKey)
    const legacy = readLegacyIds(scope)
    if ((!inFlight || inFlight.size === 0) && (!fallback || fallback.size === 0)) {
        return legacy
    }
    const ids = new Set<string>(legacy)
    if (inFlight) {
        for (const sessionId of inFlight.keys()) ids.add(sessionId)
    }
    if (fallback) {
        for (const sessionId of fallback.keys()) ids.add(sessionId)
    }
    return ids
}

export function hasUnconfirmedArchive(scope: string | null, sessionId: string): boolean {
    return readAllUnconfirmedIds(scope).has(sessionId)
}

/**
 * Subscribes only to whether `sessionId` has a transient or legacy cleanup
 * retry so updates for unrelated sessions leave this row's snapshot unchanged.
 */
export function useHasUnconfirmedArchive(scope: string | null, sessionId: string): boolean {
    return useSyncExternalStore(
        subscribeUnconfirmedChange,
        () => hasUnconfirmedArchive(scope, sessionId),
        () => false
    )
}

export type UnconfirmedArchiveSnapshot = {
    scope: string | null
    sessionId: string
    fallbackToken: number | null
    hadLegacyEntry: boolean
}

/**
 * Captures the transient fallback retry token and any pre-upgrade legacy entry
 * already present for `sessionId` when an archive request starts so a delayed
 * success never clears a newer retry recorded after an in-place reopen.
 */
export function captureUnconfirmedArchiveSnapshot(
    scope: string | null,
    sessionId: string
): UnconfirmedArchiveSnapshot {
    const scopeKey = scope ?? ''
    const fallbackToken = fallbackRetriesByScope.get(scopeKey)?.get(sessionId)?.token ?? null
    const hadLegacyEntry = readLegacyIds(scope).has(sessionId)
    return { scope, sessionId, fallbackToken, hadLegacyEntry }
}

function beginUnconfirmedArchiveAttempt(
    scope: string | null,
    sessionId: string
): { attemptToken: number; snapshot: UnconfirmedArchiveSnapshot } {
    const snapshot = captureUnconfirmedArchiveSnapshot(scope, sessionId)
    const attemptToken = nextAttemptToken++
    const scopeKey = scope ?? ''
    let bySession = inFlightByScope.get(scopeKey)
    if (!bySession) {
        bySession = new Map()
        inFlightByScope.set(scopeKey, bySession)
    }
    let tokens = bySession.get(sessionId)
    if (!tokens) {
        tokens = new Set()
        bySession.set(sessionId, tokens)
    }
    tokens.add(attemptToken)
    notifyUnconfirmedChange()
    return { attemptToken, snapshot }
}

function finishInFlightAttempt(scope: string | null, sessionId: string, attemptToken: number): boolean {
    const scopeKey = scope ?? ''
    const bySession = inFlightByScope.get(scopeKey)
    const tokens = bySession?.get(sessionId)
    if (!tokens?.delete(attemptToken)) return false
    if (tokens.size === 0) bySession?.delete(sessionId)
    if (bySession && bySession.size === 0) inFlightByScope.delete(scopeKey)
    return true
}

function completeUnconfirmedArchiveAttempt(
    scope: string | null,
    sessionId: string,
    attemptToken: number,
    snapshot: UnconfirmedArchiveSnapshot
): void {
    const removedInFlight = finishInFlightAttempt(scope, sessionId, attemptToken)
    const clearedSnapshot = clearCapturedUnconfirmedArchiveInternal(snapshot)
    if (removedInFlight || clearedSnapshot) {
        notifyUnconfirmedChange()
    }
}

function rejectUnconfirmedArchiveAttempt(scope: string | null, sessionId: string, attemptToken: number): void {
    if (finishInFlightAttempt(scope, sessionId, attemptToken)) {
        notifyUnconfirmedChange()
    }
}

function failUnconfirmedArchiveAttempt(
    scope: string | null,
    sessionId: string,
    attemptToken: number,
    basis?: { baseMetadataVersion: number; baseHadConfirmedCleanup: boolean }
): void {
    finishInFlightAttempt(scope, sessionId, attemptToken)
    const scopeKey = scope ?? ''
    let fallback = fallbackRetriesByScope.get(scopeKey)
    if (!fallback) {
        fallback = new Map()
        fallbackRetriesByScope.set(scopeKey, fallback)
    }
    fallback.set(sessionId, {
        token: nextAttemptToken++,
        baseMetadataVersion: basis?.baseMetadataVersion ?? 0,
        baseHadConfirmedCleanup: basis?.baseHadConfirmedCleanup ?? false,
    })
    notifyUnconfirmedChange()
}

function clearCapturedUnconfirmedArchiveInternal(snapshot: UnconfirmedArchiveSnapshot): boolean {
    const { scope, sessionId, fallbackToken, hadLegacyEntry } = snapshot
    let changed = false
    const scopeKey = scope ?? ''
    if (fallbackToken !== null) {
        const fallback = fallbackRetriesByScope.get(scopeKey)
        if (fallback?.get(sessionId)?.token === fallbackToken) {
            fallback.delete(sessionId)
            if (fallback.size === 0) fallbackRetriesByScope.delete(scopeKey)
            changed = true
        }
    }
    if (scope && hadLegacyEntry) {
        try {
            const lKey = legacyStorageKey(scope)
            const legacyRaw = localStorage.getItem(lKey)
            if (legacyRaw !== null) {
                const current = parseLegacyBuckets(legacyRaw)
                let legacyChanged = false
                const next: Record<string, string[]> = {}
                for (const [leaderId, ids] of Object.entries(current)) {
                    const filtered = ids.filter(id => id !== sessionId)
                    if (filtered.length !== ids.length) legacyChanged = true
                    if (filtered.length > 0) next[leaderId] = filtered
                }
                if (legacyChanged) {
                    localStorage.setItem(lKey, JSON.stringify(next))
                    cachedLegacyByScope.delete(scope)
                    changed = true
                }
            }
        } catch { /* ignore */ }
    }
    return changed
}

export function clearCapturedUnconfirmedArchive(snapshot: UnconfirmedArchiveSnapshot): void {
    if (clearCapturedUnconfirmedArchiveInternal(snapshot)) {
        notifyUnconfirmedChange()
    }
}

export function clearUnconfirmedArchive(scope: string | null, sessionId: string): void {
    clearCapturedUnconfirmedArchive(captureUnconfirmedArchiveSnapshot(scope, sessionId))
}

/**
 * Reconcile settled local fallback retries (and any pre-upgrade legacy records)
 * with hub-confirmed Runner cleanup for the same archive attempt (for example,
 * when another tab or device finished the retry). Preserves in-flight requests
 * and retries recorded for later attempts.
 */
export function reconcileConfirmedArchiveCleanups(
    scope: string | null,
    sessions: readonly SessionSummary[]
): void {
    const scopeKey = scope ?? ''
    const fallback = fallbackRetriesByScope.get(scopeKey)
    const legacy = readLegacyIds(scope)
    if ((!fallback || fallback.size === 0) && legacy.size === 0) return

    const inFlight = inFlightByScope.get(scopeKey)
    const legacyToClear: string[] = []
    let changed = false

    for (const session of sessions) {
        const isConfirmedArchived = !session.active
            && !isLiveLifecycleState(session.metadata?.lifecycleState)
            && session.metadata?.lifecycleState === 'archived'
            && session.metadata?.archiveCleanupUnconfirmed !== true
            && session.metadata?.archiveCleanupConfirmed === true
        if (!isConfirmedArchived) continue
        if (inFlight?.has(session.id)) continue

        const entry = fallback?.get(session.id)
        if (entry) {
            const confirmedForAttempt = session.metadataVersion > entry.baseMetadataVersion
                || (session.metadataVersion === entry.baseMetadataVersion && !entry.baseHadConfirmedCleanup)
            if (confirmedForAttempt) {
                fallback!.delete(session.id)
                if (fallback!.size === 0) fallbackRetriesByScope.delete(scopeKey)
                changed = true
            }
        }

        if (legacy.has(session.id)) {
            legacyToClear.push(session.id)
        }
    }

    if (scope && legacyToClear.length > 0) {
        try {
            const lKey = legacyStorageKey(scope)
            const legacyRaw = localStorage.getItem(lKey)
            if (legacyRaw !== null) {
                const clearSet = new Set(legacyToClear)
                const current = parseLegacyBuckets(legacyRaw)
                let legacyChanged = false
                const next: Record<string, string[]> = {}
                for (const [leaderId, ids] of Object.entries(current)) {
                    const filtered = ids.filter(id => !clearSet.has(id))
                    if (filtered.length !== ids.length) legacyChanged = true
                    if (filtered.length > 0) next[leaderId] = filtered
                }
                if (legacyChanged) {
                    localStorage.setItem(lKey, JSON.stringify(next))
                    cachedLegacyByScope.delete(scope)
                    changed = true
                }
            }
        } catch { /* ignore */ }
    }

    if (changed) {
        notifyUnconfirmedChange()
    }
}

/** A spawned session the hub has created whose agent has not connected yet. */
const STARTING_MEMBER_WINDOW_MS = 2 * 60_000
function isStarting(session: SessionSummary, now: number): boolean {
    return !session.active
        && !session.metadata?.lifecycleState
        && now - (session.createdAt ?? 0) < STARTING_MEMBER_WINDOW_MS
}

/**
 * Sessions dissolving the group led by `leader` would archive: every running
 * (or unconfirmed) member, then the leader if it is running or unconfirmed.
 * Empty when there is nothing left to dissolve.
 */
export function getGroupDissolveTargets(
    leader: SessionSummary,
    members: readonly SessionSummary[],
    scope: string | null
): { members: SessionSummary[]; leader: SessionSummary[]; live: SessionSummary[] } {
    const unconfirmed = readAllUnconfirmedIds(scope)
    const targetMembers = members.filter(member => isArchivable(member) || unconfirmed.has(member.id))
    const liveLeader = isArchivable(leader) || unconfirmed.has(leader.id) ? [leader] : []
    return { members: targetMembers, leader: liveLeader, live: [...targetMembers, ...liveLeader] }
}

/**
 * Whether the leader's menu offers Dissolve group: a member is left to archive
 * or still starting, or an earlier dissolve owes the leader a retry. A running
 * leader with only archived members is just Archive.
 */
export function canDissolveGroup(
    leader: SessionSummary,
    members: readonly SessionSummary[],
    scope: string | null,
    now: number
): boolean {
    if (getGroupDissolveTargets(leader, members, scope).members.length > 0) return true
    if (leader.metadata?.archiveCleanupUnconfirmed === true || readAllUnconfirmedIds(scope).has(leader.id)) return true
    return isArchivable(leader) && members.some(member => isStarting(member, now))
}

const subscribeNoop = () => () => {}

/**
 * Subscribes to `canDissolveGroup` only while a leader's action menu is open
 * so cross-tab cleanup reconciliation clearing a member's retry updates the
 * open menu immediately without adding subscriptions to closed rows.
 */
export function useCanDissolveGroup(
    enabled: boolean,
    leader: SessionSummary,
    members: readonly SessionSummary[] | undefined,
    scope: string | null,
    now: number
): boolean {
    const active = enabled && Boolean(members && members.length > 0)
    return useSyncExternalStore(
        active ? subscribeUnconfirmedChange : subscribeNoop,
        () => (active && members ? canDissolveGroup(leader, members, scope, now) : false),
        () => false
    )
}

/**
 * Confirms and runs dissolving a session group: archives its members, then
 * its leader. The group is only the spawn relationship, so nothing else has
 * to be removed, and the archived sessions stay grouped in the list.
 *
 * `members` is every member of the leader, not only the rows the list shows.
 * Opened from the leader row's action menu.
 */
export function DissolveGroupDialog(props: {
    leader: SessionSummary
    members: readonly SessionSummary[]
    leaderTitle: string
    api: ApiClient | null
    onClose: () => void
}) {
    const { leader, api, leaderTitle, onClose } = props
    const { t } = useTranslation()
    const addToast = useAddToast()
    const queryClient = useQueryClient()
    const scope = api?.getReadStateScope?.() ?? null
    // Freeze target IDs and cleanup-only flags when the dialog opens so an SSE
    // in-place reopen while waiting for confirmation cannot drop `cleanupOnly`,
    // while computing impact warnings from the latest summaries for those IDs.
    const [initialTargets] = useState(() => {
        const targets = getGroupDissolveTargets(leader, props.members, scope)
        return {
            members: targets.members.map((session): DissolveTarget => ({
                id: session.id,
                cleanupOnly: isCleanupOnlyTarget(session)
            })),
            leader: targets.leader.map((session): DissolveTarget => ({
                id: session.id,
                cleanupOnly: isCleanupOnlyTarget(session)
            })),
            initialById: new Map(targets.live.map((session) => [session.id, session])),
            liveIds: targets.live.map((session) => session.id),
        }
    })
    const { members: targetMembers, leader: liveLeader, initialById, liveIds } = initialTargets
    const latestById = new Map<string, SessionSummary>([[leader.id, leader]])
    for (const member of props.members) {
        latestById.set(member.id, member)
    }
    const live = liveIds
        .map((id) => latestById.get(id) ?? initialById.get(id))
        .filter((session): session is SessionSummary => session !== undefined)

    const dissolve = useMutation({
        mutationFn: async () => {
            if (!api) return
            const report = (body: string) => addToast({ title: t('dialog.archive.error'), body, sessionId: '', url: '' })
            // Per-session archive key so row spinners and the delete dialog's
            // waiting-for-archive guard see each request. Durable cleanup retry
            // state is persisted on the hub (`metadata.archiveCleanupUnconfirmed`);
            // transient in-memory state covers in-flight requests and hubs that
            // predate the hub marker.
            const archive = async (target: DissolveTarget, expectedGroupLeaderId: string | null) => {
                const { id, cleanupOnly } = target
                const baseSession = latestById.get(id) ?? initialById.get(id)
                const attemptBasis = {
                    baseMetadataVersion: baseSession?.metadataVersion ?? 0,
                    baseHadConfirmedCleanup: baseSession?.metadata?.archiveCleanupConfirmed === true,
                }
                const { attemptToken, snapshot } = beginUnconfirmedArchiveAttempt(scope, id)
                const options = cleanupOnly
                    ? { expectedGroupLeaderId, cleanupOnly: true }
                    : { expectedGroupLeaderId }
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(id),
                    mutationFn: () => api.archiveSession(id, options)
                })
                try {
                    await observer.mutate()
                    completeUnconfirmedArchiveAttempt(scope, id, attemptToken, snapshot)
                } catch (error) {
                    if (isGroupMembershipChangedError(error)) {
                        rejectUnconfirmedArchiveAttempt(scope, id, attemptToken)
                    } else if (isSessionReopenedError(error)) {
                        completeUnconfirmedArchiveAttempt(scope, id, attemptToken, snapshot)
                    } else {
                        failUnconfirmedArchiveAttempt(scope, id, attemptToken, attemptBasis)
                        const cachedSessions = queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)?.sessions
                        if (cachedSessions) {
                            reconcileConfirmedArchiveCleanups(scope, cachedSessions)
                        }
                    }
                    throw error
                } finally {
                    observer.reset()
                }
            }
            // Members first. A member that could not be stopped may still be
            // working, and its reply reaches the operator through the leader,
            // so the leader keeps running until every member is archived.
            const memberResults = await Promise.allSettled(
                targetMembers.map(member => archive(member, leader.id))
            )
            const membershipChanged = memberResults.some(
                result => result.status === 'rejected' && isGroupMembershipChangedError(result.reason)
            )
            const reopenedMembers = memberResults.filter(
                result => result.status === 'rejected' && isSessionReopenedError(result.reason)
            ).length
            const failed = memberResults.filter(
                result => result.status === 'rejected'
                    && !isGroupMembershipChangedError(result.reason)
                    && !isSessionReopenedError(result.reason)
            ).length
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            if (failed > 0) {
                report(t('dialog.dissolveGroup.membersFailed', { n: failed, total: memberResults.length }))
                return
            }
            if (membershipChanged) {
                report(t('dialog.dissolveGroup.membershipChanged'))
                return
            }
            if (reopenedMembers > 0) {
                report(t('dialog.dissolveGroup.membersRunning', { n: reopenedMembers }))
                return
            }
            if (liveLeader.length === 0) return

            // Ask the hub again: the leader may have spawned another member
            // since the confirmation, an archived member or cleanup-only leader
            // can be reopened from another client, or leadership may have moved.
            const leaderTarget = liveLeader[0]!
            const leaderPrecheckSnapshot = captureUnconfirmedArchiveSnapshot(scope, leader.id)
            let running: number
            let leaderStillLeads: boolean
            let leaderReopened: boolean
            try {
                const { sessions } = await api.getSessions()
                reconcileConfirmedArchiveCleanups(scope, sessions)
                const now = api.hubClock?.now() ?? Date.now()
                const freshLeader = sessions.find(session => session.id === leader.id)
                leaderStillLeads = !freshLeader || !freshLeader.metadata?.groupLeaderId
                leaderReopened = leaderTarget.cleanupOnly
                    && Boolean(freshLeader && !isCleanupOnlyTarget(freshLeader))
                const currentUnconfirmed = readAllUnconfirmedIds(scope)
                running = sessions.filter(session => session.id !== leader.id
                    && session.metadata?.groupLeaderId === leader.id
                    && (isArchivable(session) || isStarting(session, now) || currentUnconfirmed.has(session.id))).length
            } catch {
                report(t('dialog.dissolveGroup.uncheckedMembers'))
                return
            }
            if (!leaderStillLeads) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                report(t('dialog.dissolveGroup.membershipChanged'))
                return
            }
            if (running > 0) {
                report(t('dialog.dissolveGroup.membersRunning', { n: running }))
                return
            }
            if (leaderReopened) {
                clearCapturedUnconfirmedArchive(leaderPrecheckSnapshot)
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                report(t('dialog.dissolveGroup.leaderReopened'))
                return
            }
            try {
                await archive(leaderTarget, null)
            } catch (error) {
                report(isGroupMembershipChangedError(error)
                    ? t('dialog.dissolveGroup.membershipChanged')
                    : isSessionReopenedError(error)
                        ? t('dialog.dissolveGroup.leaderReopened')
                        : t('dialog.archiveAll.failed', { n: 1, total: live.length }))
            } finally {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            }
        }
    })

    if (!api || live.length === 0) {
        return null
    }

    // Hub time, as the member line uses, so both count the same job heartbeats.
    const impact = summarizeGroupDissolve(live, api.hubClock?.now())
    const description = [
        t('dialog.dissolveGroup.description', { n: live.length, name: leaderTitle }),
        impact.working > 0 ? t('dialog.dissolveGroup.working', { n: impact.working }) : null,
        impact.waiting > 0 ? t('dialog.dissolveGroup.waiting', { n: impact.waiting }) : null,
        impact.worktree > 0 ? t('dialog.dissolveGroup.worktree', { n: impact.worktree }) : null,
    ].filter(Boolean).join(' ')

    return (
        <ConfirmDialog
            isOpen
            onClose={onClose}
            title={t('sessions.members.dissolve')}
            description={description}
            confirmLabel={t('dialog.archive.confirm')}
            confirmingLabel={t('dialog.archive.confirming')}
            onConfirm={dissolve.mutateAsync}
            isPending={dissolve.isPending}
            destructive
        />
    )
}
