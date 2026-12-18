import { useEffect, useRef, useState } from 'react'
import type { SessionSummary } from '@/types/api'
import { getSessionTitle } from '@/lib/sessionTitle'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

export type ResolvedHintTarget = {
    session: SessionSummary
    title: string
    reason: string
    note: string | null
    observedAt: number
    observedKey: string
}

/**
 * Confirm list before bulk-dismissing sessions whose cited blockers appear
 * resolved (#2966 advisory). Inference proposes; this dialog is how the
 * operator disposes — each confirm runs the existing manual blocked-ack path.
 */
export function BulkDismissResolvedDialog(props: {
    isOpen: boolean
    targets: ResolvedHintTarget[]
    isPending?: boolean
    onClose: () => void
    onConfirm: (targets: ResolvedHintTarget[]) => Promise<unknown>
    returnFocusTo?: () => HTMLElement | null
}) {
    const { t } = useTranslation()
    const [error, setError] = useState<string | null>(null)
    const dialogRef = useRef<HTMLDivElement>(null)
    const confirmRef = useRef<HTMLButtonElement>(null)
    const inFlightRef = useRef(false)
    const returnFocusRef = useRef(props.returnFocusTo)
    returnFocusRef.current = props.returnFocusTo

    useEffect(() => {
        if (!props.isOpen) return
        return () => returnFocusRef.current?.()?.focus?.()
    }, [props.isOpen])

    useEffect(() => {
        if (props.isOpen) {
            setError(null)
            // Focus the confirm button so Enter is deliberate after scanning
            // the list — Escape still cancels via the key handler below.
            queueMicrotask(() => confirmRef.current?.focus())
        }
    }, [props.isOpen])

    useEffect(() => {
        if (!props.isOpen) return
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault()
                props.onClose()
            }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [props.isOpen, props.onClose])

    if (!props.isOpen || props.targets.length === 0) return null

    const submit = async () => {
        if (inFlightRef.current || props.isPending) return
        inFlightRef.current = true
        setError(null)
        try {
            await props.onConfirm(props.targets)
            props.onClose()
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        } finally {
            inFlightRef.current = false
        }
    }

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            role="presentation"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget && !props.isPending) props.onClose()
            }}
        >
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby="bulk-dismiss-resolved-title"
                data-testid="bulk-dismiss-resolved-dialog"
                className="flex max-h-[min(32rem,90vh)] w-full max-w-lg flex-col rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] shadow-lg"
            >
                <div className="border-b border-[var(--app-border)] px-4 py-3">
                    <h2
                        id="bulk-dismiss-resolved-title"
                        className="text-sm font-semibold text-[var(--app-fg)]"
                    >
                        {t('sessions.resolvedHint.dialogTitle')}
                    </h2>
                    <p className="mt-1 text-xs text-[var(--app-hint)]">
                        {t('sessions.resolvedHint.dialogDescription')}
                    </p>
                </div>
                <ul
                    data-testid="bulk-dismiss-resolved-list"
                    className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
                >
                    {props.targets.map((target) => (
                        <li
                            key={target.session.id}
                            data-testid="bulk-dismiss-resolved-item"
                            data-session-id={target.session.id}
                            className="rounded-md px-2 py-2 text-sm"
                        >
                            <div className="truncate font-medium text-[var(--app-fg)]" title={target.title}>
                                {target.title}
                            </div>
                            <div className="mt-0.5 truncate text-xs text-[var(--app-hint)]" title={target.note ?? target.reason}>
                                {target.note ?? target.reason}
                            </div>
                        </li>
                    ))}
                </ul>
                {error ? (
                    <p className="px-4 pb-2 text-xs text-[var(--app-badge-error-text)]" role="alert">
                        {error}
                    </p>
                ) : null}
                <div className="flex items-center justify-end gap-2 border-t border-[var(--app-border)] px-4 py-3">
                    <button
                        type="button"
                        className="rounded-md px-3 py-1.5 text-sm text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)]"
                        onClick={props.onClose}
                        disabled={props.isPending}
                    >
                        {t('button.cancel')}
                    </button>
                    <button
                        ref={confirmRef}
                        type="button"
                        data-testid="bulk-dismiss-resolved-confirm"
                        className={cn(
                            'rounded-md bg-[var(--app-badge-warning-bg)] px-3 py-1.5 text-sm font-semibold text-[var(--app-badge-warning-text)]',
                            'hover:opacity-90 disabled:opacity-50'
                        )}
                        disabled={props.isPending}
                        onClick={() => void submit()}
                    >
                        {props.isPending
                            ? t('sessions.resolvedHint.confirming')
                            : t('sessions.resolvedHint.confirm', { count: props.targets.length })}
                    </button>
                </div>
            </div>
        </div>
    )
}

export function toResolvedHintTargets(sessions: SessionSummary[]): ResolvedHintTarget[] {
    const targets: ResolvedHintTarget[] = []
    for (const session of sessions) {
        const hint = session.blockerResolutionHint
        if (!hint) continue
        targets.push({
            session,
            title: getSessionTitle(session),
            reason: hint.reason,
            note: hint.observedNote ?? session.lastNotify?.note ?? null,
            observedAt: hint.observedAt,
            observedKey: hint.observedKey
        })
    }
    return targets
}
