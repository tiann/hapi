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
    const liveMembers = props.members.filter(isArchivable)
    const liveLeader = isArchivable(leader) ? [leader] : []
    const live = [...liveMembers, ...liveLeader]

    const dissolve = useMutation({
        mutationFn: async () => {
            if (!api) return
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
            const memberResults = await Promise.allSettled(liveMembers.map(archive))
            const failedMembers = memberResults.filter((result) => result.status === 'rejected').length
            const leaderResults = failedMembers > 0 ? [] : await Promise.allSettled(liveLeader.map(archive))
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            const failedLeader = leaderResults.filter((result) => result.status === 'rejected').length
            if (failedMembers > 0) {
                addToast({
                    title: t('dialog.archive.error'),
                    body: t('dialog.dissolveGroup.membersFailed', { n: failedMembers, total: memberResults.length }),
                    sessionId: '',
                    url: ''
                })
            } else if (failedLeader > 0) {
                addToast({
                    title: t('dialog.archive.error'),
                    body: t('dialog.archiveAll.failed', { n: failedLeader, total: live.length }),
                    sessionId: '',
                    url: ''
                })
            }
        }
    })

    if (!api || live.length === 0) {
        return null
    }

    const impact = summarizeGroupDissolve(live)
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
