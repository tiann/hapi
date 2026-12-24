import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { sessionRunsOtherBuild } from '@hapi/protocol'
import type { ReopenSessionResponse } from '@hapi/protocol/apiTypes'
import type { Machine, Session } from '@/types/api'
import { ApiError, type ApiClient } from '@/api/client'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { queryKeys } from '@/lib/query-keys'
import { formatReopenError } from '@/lib/reopenError'
import { useToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'

/** Shown only while the session runs another build than its runner. */
export function SessionRestartButton({ api, session, machine, onRestarted }: {
    api: ApiClient | null
    session: Session
    machine: Machine | undefined
    onRestarted: (result: ReopenSessionResponse) => Promise<void> | void
}) {
    const { t } = useTranslation()
    const { addToast } = useToast()
    const queryClient = useQueryClient()
    const [restarting, setRestarting] = useState(false)
    const [confirmOpen, setConfirmOpen] = useState(false)

    const outdated = session.active && machine?.active === true && sessionRunsOtherBuild(session.metadata, machine.metadata)
    if (!api || (!outdated && !restarting)) return null

    const restart = async (force: boolean) => {
        setRestarting(true)
        try {
            await onRestarted(await api.restartSession(session.id, force))
        } catch (error) {
            if (!force && error instanceof ApiError && error.code === 'session_busy') {
                setConfirmOpen(true)
                return
            }
            addToast({ title: t('session.restart.failed'), body: formatReopenError(error), sessionId: session.id, url: `/sessions/${session.id}` })
        } finally {
            setRestarting(false)
            void queryClient.invalidateQueries({ queryKey: queryKeys.session(session.id) })
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        }
    }

    return (
        <>
            <button
                type="button"
                onClick={() => void restart(false)}
                disabled={restarting}
                className="flex h-8 shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium text-[var(--app-link)] transition-colors hover:bg-[var(--app-secondary-bg)] disabled:opacity-60"
                title={t('session.restart.hint')}
                aria-label={t('session.restart.action')}
            >
                <svg className={restarting ? 'animate-spin' : undefined} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
                    <path d="M21 3v5h-5" />
                </svg>
                <span className="hidden split:inline">{t('session.restart.action')}</span>
            </button>
            <ConfirmDialog
                isOpen={confirmOpen}
                onClose={() => setConfirmOpen(false)}
                title={t('session.restart.busyTitle')}
                description={t('session.restart.busyBody')}
                confirmLabel={t('session.restart.action')}
                confirmingLabel={t('session.restart.action')}
                onConfirm={async () => { void restart(true) }}
                isPending={false}
                destructive
            />
        </>
    )
}
