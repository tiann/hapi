import { Link, useLocation, useNavigate } from '@tanstack/react-router'
import { useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent } from 'react'
import { getSessionReplacementNavigation, PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { Toast } from '@/components/ui/Toast'
import { useToast, type Toast as ToastData } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'

function ToastItem({ toast }: { toast: ToastData }) {
    const navigate = useNavigate()
    const { t } = useTranslation()
    const { removeToast, setToastPaused } = useToast()
    const hovered = useRef(false)
    const focused = useRef(false)
    const actionLinkRef = useRef<HTMLAnchorElement>(null)
    const actionRef = useRef<HTMLButtonElement>(null)
    const compactRef = useRef<HTMLButtonElement>(null)
    const [collapsed, setCollapsed] = useState(false)
    const checking = Boolean(toast.reopenFeedback?.checking)
    const canCollapse = checking || Boolean(toast.reopenFeedback?.unconfirmed)
    const showCompact = collapsed && canCollapse
    const linkLabel = toast.sessionLinkLabel ?? (toast.reopenFeedback ? t('session.action.enter') : undefined)
    const explicitActions = Boolean(toast.explicitActions || toast.reopenFeedback || linkLabel)
    const pathname = useLocation({ select: location => location.pathname })
    const targetNavigation = getSessionReplacementNavigation(toast.reopenFeedback?.key ?? '', pathname)
    useLayoutEffect(() => {
        if (!focused.current || document.activeElement !== document.body) return
        const target = actionLinkRef.current ?? compactRef.current ?? actionRef.current
        if (target) target.focus({ preventScroll: true })
        else {
            focused.current = false
            setToastPaused(toast.id, hovered.current)
        }
    }, [toast, setToastPaused, showCompact])
    const updateTimer = () => setToastPaused(toast.id, hovered.current || focused.current)
    const timerHandlers = {
        onPointerEnter: (event: PointerEvent<HTMLElement>) => {
            if (event.pointerType === 'touch') return
            hovered.current = true
            updateTimer()
        },
        onPointerLeave: () => { hovered.current = false; updateTimer() },
        onFocus: () => { focused.current = true; updateTimer() },
        onBlur: (event: FocusEvent<HTMLElement>) => {
            if (event.currentTarget.contains(event.relatedTarget)) return
            focused.current = false
            updateTimer()
        },
    }
    const close = () => removeToast(toast.id)
    const openLegacyToast = () => {
        close()
        if (toast.sessionId) {
            void navigate({ to: '/sessions/$sessionId', params: { sessionId: toast.sessionId }, ...PRESERVE_SESSION_SIDEBAR_SCROLL })
        } else if (toast.url) {
            void navigate({ to: toast.url })
        }
    }
    if (showCompact) {
        return <button
            ref={compactRef}
            type="button"
            aria-description={toast.body}
            title={toast.body}
            className="pointer-events-auto min-h-8 max-w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 text-xs font-semibold text-[var(--app-link)] shadow-lg hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11"
            onClick={() => setCollapsed(false)}
            {...timerHandlers}
        >{t('dialog.reopen.showStatus')}</button>
    }
    return (
        <Toast
            title={toast.title}
            body={toast.body}
            action={toast.action ? {
                label: toast.action.label,
                onClick: () => {
                    if (checking) return
                    if (!toast.reopenFeedback) close()
                    toast.action?.onClick()
                },
            } : undefined}
            secondaryAction={checking ? undefined : toast.secondaryAction}
            actionRef={actionRef}
            actionDisabled={checking}
            actionLink={toast.sessionId && linkLabel ? (
                <Link
                    ref={actionLinkRef}
                    {...targetNavigation}
                    params={{ sessionId: toast.sessionId }}
                    {...PRESERVE_SESSION_SIDEBAR_SCROLL}
                    className="inline-flex min-h-8 shrink-0 items-center rounded-md px-2 py-1 text-xs font-semibold text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11"
                    onClick={event => {
                        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) close()
                    }}
                >{linkLabel}</Link>
            ) : undefined}
            className={explicitActions ? undefined : 'cursor-pointer'}
            onClick={explicitActions ? undefined : openLegacyToast}
            {...timerHandlers}
            closeLabel={t('dialog.reopen.dismiss')}
            onClose={canCollapse ? () => setCollapsed(true) : close}
        />
    )
}

export function ToastContainer() {
    const { toasts } = useToast()

    if (toasts.length === 0) {
        return null
    }

    return (
        <div
            className="hapi-toast-stack pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+1rem)] z-50 flex flex-col items-center gap-2 px-3 split:inset-x-auto split:end-4 split:items-end"
            aria-live="polite"
        >
            {toasts.map((toast) => (
                <ToastItem key={toast.id} toast={toast} />
            ))}
        </div>
    )
}
