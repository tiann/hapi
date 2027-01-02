import { useEffect, useState } from 'react'
import { MutationObserver, useMutation, useQueryClient } from '@tanstack/react-query'
import { isStartingSession } from '@hapi/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { useAddToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { summarizeGroupDissolve } from '@/lib/sessionGroups'
import { sessionArchiveMutationKey } from '@/hooks/mutations/useSessionActions'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { isArchivable } from '@/components/ProjectGroupRow'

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

/** Whether this browser still owes any of these sessions of the group an archive retry. */
export function hasUnconfirmedDissolve(
    scope: string | null,
    leaderId: string,
    sessions: readonly SessionSummary[]
): boolean {
    const unconfirmed = readUnconfirmed(scope, leaderId)
    return sessions.some(session => unconfirmed.has(session.id))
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
    return isArchivable(leader) && members.some(member => isStartingSession(member, now))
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
    const targets = getGroupDissolveTargets(leader, props.members, scope)
    // Only the sessions counted when the dialog opened. One that joins later is
    // not archived; the check before the leader's archive finds it running.
    const [openedWith] = useState(() => new Set(targets.live.map(session => session.id)))
    const counted = (session: SessionSummary) => openedWith.has(session.id)
    const targetMembers = targets.members.filter(counted)
    const liveLeader = targets.leader.filter(counted)
    const live = [...targetMembers, ...liveLeader]

    const dissolve = useMutation({
        mutationFn: async () => {
            if (!api) return
            const report = (body: string) => addToast({ title: t('dialog.archive.error'), body, sessionId: '', url: '' })
            // Per-session archive key so row spinners and the delete dialog's
            // waiting-for-archive guard see each request.
            // Recorded before the request and cleared on success or once the
            // session has already moved elsewhere.
            const archive = async (session: SessionSummary, groupLeaderId: string | null) => {
                const owedBefore = readUnconfirmed(scope, leader.id).has(session.id)
                updateUnconfirmed(scope, leader.id, ids => ids.add(session.id))
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(session.id),
                    mutationFn: () => api.archiveSession(session.id, groupLeaderId)
                })
                try {
                    await observer.mutate()
                } catch (error) {
                    const code = error instanceof ApiError && error.status === 409 ? error.code : undefined
                    if (code !== 'group_changed') {
                        // The hub refused before it started, so this request leaves nothing to retry.
                        if (code === 'group_members_running' && !owedBefore) {
                            updateUnconfirmed(scope, leader.id, ids => ids.delete(session.id))
                        }
                        throw error
                    }
                } finally {
                    observer.reset()
                }
                updateUnconfirmed(scope, leader.id, ids => ids.delete(session.id))
            }
            // Members first. A member that could not be stopped may still be
            // working, and its reply reaches the operator through the leader,
            // so the leader keeps running until every member is archived.
            const memberResults = await Promise.allSettled(targetMembers.map(member => archive(member, leader.id)))
            const failed = memberResults.filter(result => result.status === 'rejected').length
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            if (failed > 0) {
                report(t('dialog.dissolveGroup.membersFailed', { n: failed, total: memberResults.length }))
                return
            }
            if (liveLeader.length === 0) return

            // Ask the hub again: the leader may have spawned another member
            // since the confirmation, and an archived member can be reopened
            // from another client under the same id.
            let running: number
            try {
                const { sessions } = await api.getSessions()
                const now = api.hubClock?.now() ?? Date.now()
                running = sessions.filter(session => session.id !== leader.id
                    && session.metadata?.groupLeaderId === leader.id
                    && (isArchivable(session) || isStartingSession(session, now))).length
            } catch {
                report(t('dialog.dissolveGroup.uncheckedMembers'))
                return
            }
            if (running > 0) {
                report(t('dialog.dissolveGroup.membersRunning', { n: running }))
                return
            }
            try {
                await archive(leader, null)
            } catch {
                report(t('dialog.archiveAll.failed', { n: 1, total: live.length }))
            } finally {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            }
        }
    })

    // Stopped elsewhere: do not come back when one of them runs again.
    const nothingLeft = live.length === 0
    useEffect(() => {
        if (nothingLeft) onClose()
    }, [nothingLeft, onClose])

    if (!api || nothingLeft) {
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
