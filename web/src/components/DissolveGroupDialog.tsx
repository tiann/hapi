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
 * the hub, by leader. A runner-owned session can read as inactive and archived
 * before its runner confirmed cleanup, so the list alone cannot tell that the
 * request still has to be retried. Kept in the browser per hub and namespace so
 * a reload does not lose the retry.
 */
const UNCONFIRMED_STORAGE_PREFIX = 'hapi.dissolve-unconfirmed.v1:'
/** Latest state per scope that could not be written to storage. */
const unsavedUnconfirmed = new Map<string, Record<string, string[]>>()

function readAllUnconfirmed(scope: string | null): Record<string, string[]> {
    const unsaved = unsavedUnconfirmed.get(scope ?? '')
    if (unsaved) return unsaved
    if (!scope) return {}
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(UNCONFIRMED_STORAGE_PREFIX + scope) ?? '{}')
        return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, string[]> : {}
    } catch { return {} }
}

function readUnconfirmed(scope: string | null, leaderId: string): Set<string> {
    const ids = readAllUnconfirmed(scope)[leaderId]
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [])
}

function updateUnconfirmed(scope: string | null, leaderId: string, change: (ids: Set<string>) => void): void {
    const all = { ...readAllUnconfirmed(scope) }
    const ids = readUnconfirmed(scope, leaderId)
    change(ids)
    if (ids.size > 0) all[leaderId] = [...ids]
    else delete all[leaderId]
    if (scope) {
        try {
            localStorage.setItem(UNCONFIRMED_STORAGE_PREFIX + scope, JSON.stringify(all))
            unsavedUnconfirmed.delete(scope)
            return
        } catch { /* e.g. quota: keep the retry for this page at least */ }
    }
    unsavedUnconfirmed.set(scope ?? '', all)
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
    const unconfirmed = readUnconfirmed(scope, leader.id)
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
    if (readUnconfirmed(scope, leader.id).has(leader.id)) return true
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
            // when the hub reports the session is no longer in this group).
            const archive = async (session: SessionSummary, expectedGroupLeaderId: string | null) => {
                updateUnconfirmed(scope, leader.id, ids => ids.add(session.id))
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(session.id),
                    mutationFn: () => api.archiveSession(session.id, { expectedGroupLeaderId })
                })
                try {
                    await observer.mutate()
                    updateUnconfirmed(scope, leader.id, ids => ids.delete(session.id))
                } catch (error) {
                    if (isGroupMembershipChangedError(error)) {
                        updateUnconfirmed(scope, leader.id, ids => ids.delete(session.id))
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
                running = sessions.filter(session => session.id !== leader.id
                    && session.metadata?.groupLeaderId === leader.id
                    && (isArchivable(session) || isStarting(session, now))).length
            } catch {
                report(t('dialog.dissolveGroup.uncheckedMembers'))
                return
            }
            if (!leaderStillLeads) {
                updateUnconfirmed(scope, leader.id, ids => ids.delete(leader.id))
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
