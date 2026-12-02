import { useState } from 'react'
import { MutationObserver, useMutation, useQueryClient } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { useAddToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { summarizeGroupDissolve } from '@/lib/sessionGroups'
import { sessionArchiveMutationKey } from '@/hooks/mutations/useSessionActions'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ArchiveIcon } from '@/components/icons'
import { isArchivable } from '@/components/ProjectGroupRow'
import { sessionBlocksHardArchive, sessionHasProtectedArchiveMarkers } from '@/lib/sessionHasLiveWork'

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
 * Dissolves a session group: archives its members, then its leader. The group
 * is only the spawn relationship, so nothing else has to be removed, and the
 * archived sessions stay grouped in the list.
 *
 * `members` is every member of the leader, not only the rows the list shows.
 */
export function DissolveGroupButton(props: {
    leader: SessionSummary
    members: readonly SessionSummary[]
    leaderTitle: string
    api: ApiClient | null
    className?: string
}) {
    const { leader, api, leaderTitle } = props
    const { t } = useTranslation()
    const addToast = useAddToast()
    const queryClient = useQueryClient()
    const [confirmOpen, setConfirmOpen] = useState(false)
    const scope = api?.getReadStateScope?.() ?? null
    const unconfirmed = readUnconfirmed(scope, leader.id)
    const targetMembers = props.members.filter(member => isArchivable(member) || unconfirmed.has(member.id))
    const liveLeader = isArchivable(leader) || unconfirmed.has(leader.id) ? [leader] : []
    const live = [...targetMembers, ...liveLeader]

    const dissolve = useMutation({
        mutationFn: async () => {
            if (!api) return
            const report = (body: string) => addToast({ title: t('dialog.archive.error'), body, sessionId: '', url: '' })
            // Fail closed on hub-visible live work (#2020): never start a
            // partial dissolve that would 409 mid-group and leave members
            // archived while others stay running. Settle first, then retry.
            const busy = live.filter((session) => (
                sessionBlocksHardArchive(session) || sessionHasProtectedArchiveMarkers(session)
            ))
            if (busy.length > 0) {
                report(t('dialog.dissolveGroup.busyBlocked', { n: busy.length }))
                return
            }
            // Per-session archive key so row spinners and the delete dialog's
            // waiting-for-archive guard see each request.
            // Recorded before the request and cleared only by its success.
            const archive = async (session: SessionSummary) => {
                updateUnconfirmed(scope, leader.id, ids => ids.add(session.id))
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(session.id),
                    mutationFn: () => api.archiveSession(session.id)
                })
                await observer.mutate().finally(() => observer.reset())
                updateUnconfirmed(scope, leader.id, ids => ids.delete(session.id))
            }
            // Members first. A member that could not be stopped may still be
            // working, and its reply reaches the operator through the leader,
            // so the leader keeps running until every member is archived.
            const memberResults = await Promise.allSettled(targetMembers.map(archive))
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
                    && (isArchivable(session) || isStarting(session, now))).length
            } catch {
                report(t('dialog.dissolveGroup.uncheckedMembers'))
                return
            }
            if (running > 0) {
                report(t('dialog.dissolveGroup.membersRunning', { n: running }))
                return
            }
            try {
                await archive(leader)
            } catch {
                report(t('dialog.archiveAll.failed', { n: 1, total: live.length }))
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
        <>
            <button
                type="button"
                onClick={() => setConfirmOpen(true)}
                className={props.className}
                title={t('sessions.members.dissolve')}
                aria-label={t('sessions.members.dissolve')}
            >
                <ArchiveIcon className="h-3.5 w-3.5" />
            </button>
            {confirmOpen ? (
                <ConfirmDialog
                    isOpen
                    onClose={() => setConfirmOpen(false)}
                    title={t('sessions.members.dissolve')}
                    description={description}
                    confirmLabel={t('dialog.archive.confirm')}
                    confirmingLabel={t('dialog.archive.confirming')}
                    onConfirm={dissolve.mutateAsync}
                    isPending={dissolve.isPending}
                    destructive
                />
            ) : null}
        </>
    )
}
