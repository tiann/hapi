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
 * and namespace so upgrades preserve in-flight retries. Lookups flatten all
 * buckets by session id so leadership takeover or leaving a group cannot
 * strand a pending cleanup retry under the old leader.
 */
const UNCONFIRMED_STORAGE_PREFIX = 'hapi.dissolve-unconfirmed.v1:'
/** Latest state per scope that could not be written to storage. */
const unsavedUnconfirmed = new Map<string, Record<string, string[]>>()
let unconfirmedRevision = 0
const unconfirmedListeners = new Set<() => void>()

function notifyUnconfirmedChange(): void {
    unconfirmedRevision += 1
    for (const listener of unconfirmedListeners) {
        listener()
    }
}

export function useUnconfirmedArchiveVersion(): number {
    return useSyncExternalStore(
        (listener) => {
            unconfirmedListeners.add(listener)
            return () => { unconfirmedListeners.delete(listener) }
        },
        () => unconfirmedRevision
    )
}

function readAllUnconfirmed(scope: string | null): Record<string, string[]> {
    const unsaved = unsavedUnconfirmed.get(scope ?? '')
    if (unsaved) return unsaved
    if (!scope) return {}
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(UNCONFIRMED_STORAGE_PREFIX + scope) ?? '{}')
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

function writeAllUnconfirmed(scope: string | null, all: Record<string, string[]>): void {
    if (scope) {
        try {
            localStorage.setItem(UNCONFIRMED_STORAGE_PREFIX + scope, JSON.stringify(all))
            unsavedUnconfirmed.delete(scope)
            notifyUnconfirmedChange()
            return
        } catch { /* e.g. quota: keep the retry for this page at least */ }
    }
    unsavedUnconfirmed.set(scope ?? '', all)
    notifyUnconfirmedChange()
}

function readAllUnconfirmedIds(scope: string | null): Set<string> {
    const ids = new Set<string>()
    for (const bucket of Object.values(readAllUnconfirmed(scope))) {
        for (const id of bucket) ids.add(id)
    }
    return ids
}

export function hasUnconfirmedArchive(scope: string | null, sessionId: string): boolean {
    return readAllUnconfirmedIds(scope).has(sessionId)
}

function addUnconfirmedArchive(scope: string | null, leaderId: string, sessionId: string): boolean {
    const all = { ...readAllUnconfirmed(scope) }
    const existing = all[leaderId] ?? []
    if (existing.includes(sessionId)) return false
    all[leaderId] = [...existing, sessionId]
    writeAllUnconfirmed(scope, all)
    return true
}

function removeUnconfirmedArchive(scope: string | null, leaderId: string, sessionId: string): void {
    const current = readAllUnconfirmed(scope)
    const existing = current[leaderId]
    if (!existing || !existing.includes(sessionId)) return
    const filtered = existing.filter(id => id !== sessionId)
    const next = { ...current }
    if (filtered.length > 0) {
        next[leaderId] = filtered
    } else {
        delete next[leaderId]
    }
    writeAllUnconfirmed(scope, next)
}

export function clearUnconfirmedArchive(scope: string | null, sessionId: string): void {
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
            // Recorded before the request and cleared only by its success (or
            // when a freshly started request was rejected for a membership mismatch).
            const archive = async (session: SessionSummary, expectedGroupLeaderId: string | null) => {
                const addedForLeader = addUnconfirmedArchive(scope, leader.id, session.id)
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(session.id),
                    mutationFn: () => api.archiveSession(session.id, { expectedGroupLeaderId })
                })
                try {
                    await observer.mutate()
                    clearUnconfirmedArchive(scope, session.id)
                } catch (error) {
                    if (isGroupMembershipChangedError(error) && addedForLeader) {
                        removeUnconfirmedArchive(scope, leader.id, session.id)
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
