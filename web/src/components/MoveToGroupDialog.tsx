import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { useSessions } from '@/hooks/queries/useSessions'
import { useMachines } from '@/hooks/queries/useMachines'
import { useMachineLabels } from '@/hooks/useMachineLabels'
import { getSessionTitle } from '@/lib/sessionTitle'
import { getSessionProjectPath } from '@/lib/sessionProjectLabel'
import { listGroupTargets } from '@/lib/sessionGroups'
import { queryKeys } from '@/lib/query-keys'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'

type MoveToGroupDialogProps = {
    session: SessionSummary
    api: ApiClient
    /** The sessions the list would show, so hidden rows are not offered. */
    listSessions: (sessions: SessionSummary[]) => SessionSummary[]
    onClose: () => void
}

export function MoveToGroupDialog(props: MoveToGroupDialogProps) {
    const { session, api, listSessions, onClose } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const { sessions } = useSessions(api)
    const { machines } = useMachines(api, true)
    const machineLabels = useMachineLabels(machines)
    const [query, setQuery] = useState('')
    const [pendingId, setPendingId] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)

    const targets = useMemo(() => {
        const listed = new Set(listSessions(sessions).map(entry => entry.id))
        return listGroupTargets(sessions, session).filter(target => listed.has(target.session.id))
    }, [sessions, session, listSessions])
    const normalizedQuery = query.trim().toLowerCase()
    const visibleTargets = useMemo(() => {
        if (!normalizedQuery) return targets
        return targets.filter(({ session: target }) =>
            getSessionTitle(target).toLowerCase().includes(normalizedQuery)
            || (getSessionProjectPath(target.metadata) ?? '').toLowerCase().includes(normalizedQuery)
        )
    }, [targets, normalizedQuery])
    const sending = pendingId !== null

    const handleChoose = async (target: SessionSummary) => {
        if (sending) return
        setError(null)
        setPendingId(target.id)
        try {
            await api.changeSessionGroup(session.id, { action: 'join', leaderId: target.id })
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            setPendingId(null)
            onClose()
        } catch (err) {
            setError(apiErrorMessage(err, t('dialog.error.default')))
            setPendingId(null)
        }
    }

    return (
        <Dialog open onOpenChange={(open) => { if (!open && !sending) onClose() }}>
            <DialogContent className="max-w-md">
                <DialogHeader>
                    <DialogTitle>{t('dialog.moveToGroup.title')}</DialogTitle>
                    <DialogDescription>
                        {t('dialog.moveToGroup.description', { name: getSessionTitle(session) })}
                    </DialogDescription>
                </DialogHeader>
                <input
                    type="search"
                    autoFocus
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t('dialog.moveToGroup.search')}
                    aria-label={t('dialog.moveToGroup.search')}
                    className="mt-3 w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                />
                {error ? (
                    <div role="alert" className="mt-3 rounded-md bg-red-50 p-3 text-sm text-red-600 dark:bg-red-900/20 dark:text-red-400">
                        {error}
                    </div>
                ) : null}
                <div className="mt-3 max-h-[55dvh] overflow-y-auto">
                    {visibleTargets.length === 0 ? (
                        <p className="px-2 py-6 text-center text-sm text-[var(--app-hint)]">
                            {targets.length === 0 ? t('dialog.moveToGroup.empty') : t('dialog.moveToGroup.noMatches')}
                        </p>
                    ) : visibleTargets.map(({ session: target, memberCount }) => {
                        const directory = getSessionProjectPath(target.metadata) ?? 'Other'
                        const machineId = target.metadata?.machineId
                        const machine = machineId ? machineLabels[machineId] : undefined
                        return (
                            <button
                                key={target.id}
                                type="button"
                                disabled={sending}
                                onClick={() => void handleChoose(target)}
                                className="flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2 py-2 text-left transition-colors hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:cursor-wait disabled:opacity-50"
                            >
                                <span className="truncate text-sm font-medium text-[var(--app-fg)]">
                                    {getSessionTitle(target)}
                                </span>
                                <span className="flex min-w-0 items-center gap-x-1.5 whitespace-nowrap text-xs text-[var(--app-hint)]">
                                    <span className="truncate">{directory}</span>
                                    {machine ? (
                                        <>
                                            <span aria-hidden="true">·</span>
                                            <span>{machine}</span>
                                        </>
                                    ) : null}
                                    {memberCount > 0 ? (
                                        <>
                                            <span aria-hidden="true">·</span>
                                            <span>{memberCount === 1
                                                ? t('sessions.members.countOne')
                                                : t('sessions.members.count', { n: memberCount })}</span>
                                        </>
                                    ) : null}
                                </span>
                            </button>
                        )
                    })}
                </div>
            </DialogContent>
        </Dialog>
    )
}
