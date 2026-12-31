import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'
import { useLayoutEffect, useRef, type ReactNode } from 'react'

function getReasonLabel(reason: string, t: (key: string) => string): string {
    if (reason === 'heartbeat-timeout') {
        return t('reconnecting.reason.heartbeatTimeout')
    }
    if (reason === 'visibility-recovery') {
        return t('reconnecting.reason.visibilityRecovery')
    }
    if (reason === 'connect-timeout') {
        return t('reconnecting.reason.connectTimeout')
    }
    if (reason === 'transport-error') {
        return t('reconnecting.reason.transportError')
    }
    if (reason === 'closed') {
        return t('reconnecting.reason.closed')
    }
    if (reason === 'error') {
        return t('reconnecting.reason.error')
    }
    return reason
}

export function ReconnectingBanner({
    isReconnecting,
    reason,
    message,
    action,
    onHeightChange
}: {
    isReconnecting: boolean
    reason?: string | null
    message?: string
    /** What the user can do about it; without one the banner shows a spinner. */
    action?: ReactNode
    onHeightChange?: (height: number) => void
}) {
    const { t } = useTranslation()
    const ref = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        if (!isReconnecting || !ref.current || !onHeightChange) return
        const element = ref.current
        const measure = () => onHeightChange(element.getBoundingClientRect().height)
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => { observer.disconnect(); onHeightChange(0) }
    }, [isReconnecting, onHeightChange])
    const reasonLabel = reason ? getReasonLabel(reason, t) : null

    if (!isReconnecting) {
        return null
    }

    // Neutral like SyncingBanner: reconnecting is routine. Amber is reserved
    // for being offline (OfflineBanner). App delays this by 2s.
    return (
        <div ref={ref} className="fixed top-0 left-0 right-0 bg-[var(--app-banner-bg)] text-[var(--app-banner-text)] text-center px-3 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] text-sm font-medium z-50 flex items-center justify-center gap-2 border-b border-[var(--app-divider)]">
            {action ? null : <Spinner size="sm" label={null} className="text-[var(--app-banner-text)]" />}
            {message ?? t('reconnecting.message')}
            {reasonLabel ? <span className="text-[var(--app-hint)]">({reasonLabel})</span> : null}
            {action}
        </div>
    )
}
