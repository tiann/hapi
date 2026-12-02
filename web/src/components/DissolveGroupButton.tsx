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

/**
 * Members whose archive request failed, by leader. Such a member can turn
 * inactive and archived before its runner confirmed cleanup; it must still be
 * retried, and confirmed, before the leader may stop.
 */
const unconfirmedMembersByLeader = new Map<string, Set<string>>()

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
    const unconfirmed = unconfirmedMembersByLeader.get(leader.id)
    const targetMembers = props.members.filter(member => isArchivable(member) || unconfirmed?.has(member.id))
    const liveLeader = isArchivable(leader) ? [leader] : []
    const live = [...targetMembers, ...liveLeader]

    const dissolve = useMutation({
        mutationFn: async () => {
            if (!api) return
            const report = (body: string) => addToast({ title: t('dialog.archive.error'), body, sessionId: '', url: '' })
            // Per-session archive key so row spinners and the delete dialog's
            // waiting-for-archive guard see each request.
            const archive = (session: SessionSummary) => {
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(session.id),
                    mutationFn: () => api.archiveSession(session.id)
                })
                return observer.mutate().finally(() => observer.reset())
            }
            // Members first. A member that could not be stopped may still be
            // working, and its reply reaches the operator through the leader,
            // so the leader keeps running until every member is archived.
            const memberResults = await Promise.allSettled(targetMembers.map(archive))
            const failedIds = new Set(targetMembers
                .filter((_, index) => memberResults[index]?.status === 'rejected')
                .map(member => member.id))
            if (failedIds.size > 0) unconfirmedMembersByLeader.set(leader.id, failedIds)
            else unconfirmedMembersByLeader.delete(leader.id)
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            if (failedIds.size > 0) {
                report(t('dialog.dissolveGroup.membersFailed', { n: failedIds.size, total: memberResults.length }))
                return
            }
            if (liveLeader.length === 0) return

            // The leader may have spawned another member since the confirmation.
            const confirmedIds = new Set(targetMembers.map(member => member.id))
            let joined: number
            try {
                const { sessions } = await api.getSessions()
                joined = sessions.filter(session => session.metadata?.groupLeaderId === leader.id
                    && !confirmedIds.has(session.id)
                    && isArchivable(session)).length
            } catch {
                report(t('dialog.dissolveGroup.uncheckedMembers'))
                return
            }
            if (joined > 0) {
                report(t('dialog.dissolveGroup.membersJoined', { n: joined }))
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
