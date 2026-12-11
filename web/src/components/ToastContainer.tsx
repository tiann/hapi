import { Link, useNavigate } from '@tanstack/react-router'
import { PRESERVE_SESSION_SIDEBAR_SCROLL } from '@/lib/sessionNavigation'
import { Toast } from '@/components/ui/Toast'
import { useToast } from '@/lib/toast-context'

export function ToastContainer() {
    const navigate = useNavigate()
    const { toasts, removeToast } = useToast()

    if (toasts.length === 0) {
        return null
    }

    return (
        <div
            className="pointer-events-none fixed inset-x-0 top-[calc(env(safe-area-inset-top)+1rem)] z-50 flex flex-col items-center gap-2 px-3"
            aria-live="polite"
        >
            {toasts.map((toast) => {
                const clickable = !toast.sessionLinkLabel && Boolean(toast.sessionId || toast.url)
                return (
                    <Toast
                        key={toast.id}
                        title={toast.title}
                        body={toast.body}
                        action={toast.action ? {
                            label: toast.action.label,
                            onClick: () => {
                                removeToast(toast.id)
                                toast.action?.onClick()
                            }
                        } : undefined}
                        actionLink={toast.sessionId && toast.sessionLinkLabel ? (
                            <Link to="/sessions/$sessionId" params={{ sessionId: toast.sessionId }}
                                {...PRESERVE_SESSION_SIDEBAR_SCROLL}
                                className="inline-flex min-h-8 shrink-0 items-center rounded-md px-2 text-xs font-semibold text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11"
                                onClick={event => {
                                    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) removeToast(toast.id)
                                }}
                            >{toast.sessionLinkLabel}</Link>
                        ) : undefined}
                        className={clickable ? 'cursor-pointer' : undefined}
                        onClick={clickable ? () => {
                            removeToast(toast.id)
                            if (toast.sessionId) {
                                void navigate({
                                    to: '/sessions/$sessionId',
                                    params: { sessionId: toast.sessionId },
                                    ...PRESERVE_SESSION_SIDEBAR_SCROLL,
                                })
                                return
                            }
                            if (toast.url) {
                                void navigate({ to: toast.url })
                            }
                        } : undefined}
                        onClose={() => removeToast(toast.id)}
                    />
                )
            })}
        </div>
    )
}
