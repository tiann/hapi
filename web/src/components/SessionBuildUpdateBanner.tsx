import { useEffect, useState } from 'react'
import { HARD_BUILD_WAIT_REASONS } from '@hapi/protocol/sessionBuild'
import { apiErrorMessage } from '@/api/client'
import type { Session } from '@/types/api'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useTranslation } from '@/lib/use-translation'

type Translate = ReturnType<typeof useTranslation>['t']

/** One line: that the session runs an older build, and what its restart waits for. */
export function sessionBuildUpdateText(update: NonNullable<Session['buildUpdate']>, t: Translate): string {
    if (update.state === 'restarting') return t('session.buildUpdate.restarting')
    if (update.state === 'failed') return t('session.buildUpdate.failed', { error: update.error ?? '' })
    const reasons = update.waitingFor.map((reason) => {
        const key = `session.buildUpdate.wait.${reason}`
        const label = t(key)
        // A newer hub may name a reason this client does not know.
        return label === key ? t('session.buildUpdate.wait.settling') : label
    })
    return t('session.buildUpdate.pending', { reasons: reasons.join(t('session.buildUpdate.separator')) })
}

/** Shown while a session still runs another build than its runner (tiann/hapi#2057). */
export function SessionBuildUpdateBanner({ update, onRestart }: {
    update: Session['buildUpdate']
    onRestart: () => Promise<void>
}) {
    const { t } = useTranslation()
    const [confirming, setConfirming] = useState(false)
    const [isPending, setIsPending] = useState(false)
    const restartable = update != null && update.state !== 'restarting'
    // The banner stays mounted: a dialog left open must not come back with the next upgrade.
    useEffect(() => {
        if (!restartable) setConfirming(false)
    }, [restartable])
    if (!update) return null

    const failed = update.state === 'failed'
    const canRestart = update.state !== 'restarting'
        && !update.waitingFor.some((reason) => HARD_BUILD_WAIT_REASONS.includes(reason) || reason === 'other-restarting')
    return (
        <div className="px-3 pt-3" data-testid="session-build-update" data-state={update.state}>
            <div
                role={failed ? 'alert' : 'status'}
                className={`mx-auto flex w-full max-w-content flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs ${failed
                    ? 'border-[var(--app-badge-error-border)] bg-[var(--app-badge-error-bg)] text-[var(--app-badge-error-text)]'
                    : 'border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)]'}`}
            >
                <span className="min-w-0 flex-1 break-words">{sessionBuildUpdateText(update, t)}</span>
                {canRestart ? (
                    <button type="button" className="shrink-0 font-medium text-[var(--app-link)]" onClick={() => setConfirming(true)}>
                        {t('session.buildUpdate.restartNow')}
                    </button>
                ) : null}
            </div>
            <ConfirmDialog
                isOpen={confirming}
                onClose={() => setConfirming(false)}
                title={t('session.buildUpdate.confirmTitle')}
                description={[
                    t('session.buildUpdate.confirmDescription'),
                    ...(update.waitingFor.includes('older-version') ? [t('session.buildUpdate.confirmOlderVersion')] : [])
                ].join('\n\n')}
                confirmLabel={t('session.buildUpdate.restartNow')}
                confirmingLabel={t('session.buildUpdate.restarting')}
                onConfirm={async () => {
                    setIsPending(true)
                    try {
                        await onRestart()
                    } catch (error) {
                        throw new Error(apiErrorMessage(error, t('dialog.error.default')))
                    } finally {
                        setIsPending(false)
                    }
                }}
                isPending={isPending}
                destructive
            />
        </div>
    )
}
