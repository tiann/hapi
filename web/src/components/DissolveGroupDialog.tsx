import { useSyncExternalStore } from 'react'
import { MutationObserver, useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { useAddToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { summarizeGroupDissolve } from '@/lib/sessionGroups'
import { sessionArchiveMutationKey } from '@/hooks/mutations/useSessionActions'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { isArchivable } from '@/components/ProjectGroupRow'

function isGroupMembershipChangedError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 409 && error.code === 'group-membership-changed'
}

/**
 * Sessions of a group whose archive was requested and not yet confirmed by
 * the hub, stored as the existing `{ [leaderId]: sessionIds[] }` map per hub
 * and namespace so upgrades preserve in-flight retries. Overlapping attempts
 * for the same `(leaderId, sessionId)` append separate entries so a rejected
 * 409 removes only its own record while preserving any sibling attempt's
 * unconfirmed retry; confirmed success removes all entries across every bucket.
 * Lookups flatten all buckets through a per-scope cache so mounted rows only
 * re-render when their own retry state flips.
 */
const UNCONFIRMED_STORAGE_PREFIX = 'hapi.dissolve-unconfirmed.v1:'
const EMPTY_BUCKETS: Readonly<Record<string, readonly string[]>> = Object.freeze({})
const EMPTY_IDS: ReadonlySet<string> = new Set()

type CachedUnconfirmedScope = {
    raw: string | null
    buckets: Record<string, string[]>
    ids: Set<string>
}

/** Latest state per scope that could not be written to storage. */
const unsavedUnconfirmed = new Map<string, CachedUnconfirmedScope>()
const cachedUnconfirmedByScope = new Map<string, CachedUnconfirmedScope>()
const confirmedClearEpochs = new Map<string, number>()
const unconfirmedListeners = new Set<() => void>()
let activeDissolveAttempts = 0
let storageListenerAttached = false

function buildIdsSet(buckets: Record<string, string[]>): Set<string> {
    const ids = new Set<string>()
    for (const list of Object.values(buckets)) {
        for (const id of list) ids.add(id)
    }
    return ids
}

function clearEpochKey(scope: string | null, sessionId: string): string {
    return `${scope ?? ''}\0${sessionId}`
}

function getClearEpoch(scope: string | null, sessionId: string): number {
    return confirmedClearEpochs.get(clearEpochKey(scope, sessionId)) ?? 0
}

function bumpClearEpoch(scope: string | null, sessionId: string): void {
    const key = clearEpochKey(scope, sessionId)
    confirmedClearEpochs.set(key, (confirmedClearEpochs.get(key) ?? 0) + 1)
}

function notifyUnconfirmedChange(): void {
    for (const listener of unconfirmedListeners) {
        listener()
    }
}

function handleStorageEvent(event: StorageEvent): void {
    if (event.key === null) {
        for (const [scope, cached] of cachedUnconfirmedByScope) {
            for (const id of cached.ids) bumpClearEpoch(scope, id)
        }
        cachedUnconfirmedByScope.clear()
        notifyUnconfirmedChange()
        return
    }
    if (!event.key.startsWith(UNCONFIRMED_STORAGE_PREFIX)) return
    const scope = event.key.slice(UNCONFIRMED_STORAGE_PREFIX.length)
    const prev = cachedUnconfirmedByScope.get(scope)
    cachedUnconfirmedByScope.delete(scope)
    const next = readCachedScope(scope)
    if (prev) {
        for (const id of prev.ids) {
            if (!next.ids.has(id)) bumpClearEpoch(scope, id)
        }
    }
    notifyUnconfirmedChange()
}

function syncStorageListener(): void {
    if (typeof window === 'undefined') return
    const shouldAttach = unconfirmedListeners.size > 0 || activeDissolveAttempts > 0
    if (shouldAttach && !storageListenerAttached) {
        window.addEventListener('storage', handleStorageEvent)
        storageListenerAttached = true
    } else if (!shouldAttach && storageListenerAttached) {
        window.removeEventListener('storage', handleStorageEvent)
        storageListenerAttached = false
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

function parseUnconfirmedRaw(raw: string | null): Record<string, string[]> {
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

function readCachedScope(scope: string | null): { buckets: Readonly<Record<string, readonly string[]>>; ids: ReadonlySet<string> } {
    const unsaved = unsavedUnconfirmed.get(scope ?? '')
    if (unsaved) return unsaved
    if (!scope) return { buckets: EMPTY_BUCKETS, ids: EMPTY_IDS }
    let raw: string | null
    try {
        raw = localStorage.getItem(UNCONFIRMED_STORAGE_PREFIX + scope)
    } catch {
        return { buckets: EMPTY_BUCKETS, ids: EMPTY_IDS }
    }
    const cached = cachedUnconfirmedByScope.get(scope)
    if (cached && cached.raw === raw) return cached
    const buckets = parseUnconfirmedRaw(raw)
    const entry: CachedUnconfirmedScope = { raw, buckets, ids: buildIdsSet(buckets) }
    cachedUnconfirmedByScope.set(scope, entry)
    return entry
}

function readAllUnconfirmed(scope: string | null): Record<string, string[]> {
    const { buckets } = readCachedScope(scope)
    const copy: Record<string, string[]> = {}
    for (const [leaderId, ids] of Object.entries(buckets)) {
        copy[leaderId] = [...ids]
    }
    return copy
}

function writeAllUnconfirmed(scope: string | null, all: Record<string, string[]>): void {
    const ids = buildIdsSet(all)
    if (scope) {
        try {
            const raw = JSON.stringify(all)
            localStorage.setItem(UNCONFIRMED_STORAGE_PREFIX + scope, raw)
            unsavedUnconfirmed.delete(scope)
            cachedUnconfirmedByScope.set(scope, { raw, buckets: all, ids })
            notifyUnconfirmedChange()
            return
        } catch { /* e.g. quota: keep the retry for this page at least */ }
    }
    unsavedUnconfirmed.set(scope ?? '', { raw: null, buckets: all, ids })
    if (scope) cachedUnconfirmedByScope.delete(scope)
    notifyUnconfirmedChange()
}

function readAllUnconfirmedIds(scope: string | null): ReadonlySet<string> {
    return readCachedScope(scope).ids
}

export function hasUnconfirmedArchive(scope: string | null, sessionId: string): boolean {
    return readAllUnconfirmedIds(scope).has(sessionId)
}

/**
 * Subscribes only to whether `sessionId` has a pending cleanup retry so updates
 * for unrelated sessions leave this row's snapshot unchanged.
 */
export function useHasUnconfirmedArchive(scope: string | null, sessionId: string): boolean {
    return useSyncExternalStore(
        subscribeUnconfirmedChange,
        () => hasUnconfirmedArchive(scope, sessionId),
        () => false
    )
}

function addUnconfirmedArchiveAttempt(scope: string | null, leaderId: string, sessionId: string): number {
    const startClearEpoch = getClearEpoch(scope, sessionId)
    const all = readAllUnconfirmed(scope)
    all[leaderId] = [...(all[leaderId] ?? []), sessionId]
    writeAllUnconfirmed(scope, all)
    return startClearEpoch
}

function removeRejectedUnconfirmedArchiveAttempt(
    scope: string | null,
    leaderId: string,
    sessionId: string,
    startClearEpoch: number
): void {
    // A confirmed clear already superseded this attempt's record; do not touch
    // any retry recorded by a later attempt.
    if (getClearEpoch(scope, sessionId) !== startClearEpoch) return
    const current = readAllUnconfirmed(scope)
    const existing = current[leaderId]
    if (!existing) return
    const idx = existing.indexOf(sessionId)
    if (idx < 0) return
    const remaining = [...existing.slice(0, idx), ...existing.slice(idx + 1)]
    if (remaining.length > 0) {
        current[leaderId] = remaining
    } else {
        delete current[leaderId]
    }
    writeAllUnconfirmed(scope, current)
}

export function clearUnconfirmedArchive(scope: string | null, sessionId: string): void {
    bumpClearEpoch(scope, sessionId)
    const current = readAllUnconfirmed(scope)
    let changed = false
    const next: Record<string, string[]> = {}
    for (const [leaderId, ids] of Object.entries(current)) {
        const filtered = ids.filter(id => id !== sessionId)
        if (filtered.length !== ids.length) changed = true
        if (filtered.length > 0) next[leaderId] = filtered
    }
    if (!changed) return
    writeAllUnconfirmed(scope, next)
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
    if (readAllUnconfirmedIds(scope).has(leader.id)) return true
    return isArchivable(leader) && members.some(member => isStarting(member, now))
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
    const { members: targetMembers, leader: liveLeader, live } = getGroupDissolveTargets(leader, props.members, scope)

    const dissolve = useMutation({
        mutationFn: async () => {
            if (!api) return
            const report = (body: string) => addToast({ title: t('dialog.archive.error'), body, sessionId: '', url: '' })
            // Per-session archive key so row spinners and the delete dialog's
            // waiting-for-archive guard see each request.
            // Recorded per attempt before the request and cleared across all
            // buckets on success, or removing only this attempt's entry when
            // rejected for a membership mismatch.
            const archive = async (session: SessionSummary, expectedGroupLeaderId: string | null) => {
                activeDissolveAttempts += 1
                syncStorageListener()
                const startClearEpoch = addUnconfirmedArchiveAttempt(scope, leader.id, session.id)
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(session.id),
                    mutationFn: () => api.archiveSession(session.id, { expectedGroupLeaderId })
                })
                try {
                    await observer.mutate()
                    clearUnconfirmedArchive(scope, session.id)
                } catch (error) {
                    if (isGroupMembershipChangedError(error)) {
                        removeRejectedUnconfirmedArchiveAttempt(scope, leader.id, session.id, startClearEpoch)
                    }
                    throw error
                } finally {
                    observer.reset()
                    activeDissolveAttempts -= 1
                    syncStorageListener()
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
            const failed = memberResults.filter(
                result => result.status === 'rejected' && !isGroupMembershipChangedError(result.reason)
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
            if (liveLeader.length === 0) return

            // Ask the hub again: the leader may have spawned another member
            // since the confirmation, an archived member can be reopened from
            // another client, or another client may have moved leadership.
            let running: number
            let leaderStillLeads: boolean
            try {
                const { sessions } = await api.getSessions()
                const now = api.hubClock?.now() ?? Date.now()
                const freshLeader = sessions.find(session => session.id === leader.id)
                leaderStillLeads = !freshLeader || !freshLeader.metadata?.groupLeaderId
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
            try {
                await archive(leader, null)
            } catch (error) {
                report(isGroupMembershipChangedError(error)
                    ? t('dialog.dissolveGroup.membershipChanged')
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
