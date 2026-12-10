import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { LoaderIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

const toastVariants = cva(
    'pointer-events-auto w-full max-w-sm rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] shadow-lg',
    {
        variants: {
            variant: {
                default: 'border-[var(--app-border)] bg-[var(--app-bg)]'
            }
        },
        defaultVariants: {
            variant: 'default'
        }
    }
)

export type ToastProps = React.HTMLAttributes<HTMLDivElement> &
    VariantProps<typeof toastVariants> & {
    title: string
    body: string
    onClose?: () => void
    closeLabel?: string
    action?: { label: string; onClick: () => void }
    actionRef?: React.Ref<HTMLButtonElement>
    secondaryAction?: { label: string; onClick: () => void }
    actionLink?: React.ReactNode
    actionDisabled?: boolean
}

export function Toast({ title, body, onClose, closeLabel = 'Dismiss', action, actionRef, secondaryAction, actionLink, actionDisabled, className, variant, ...props }: ToastProps) {
    const handleClose = (event: React.MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation()
        onClose?.()
    }
    const handleAction = (event: React.MouseEvent<HTMLButtonElement>) => {
        event.stopPropagation()
        action?.onClick()
    }

    return (
        <div className={cn(toastVariants({ variant }), className)} role="status" {...props}>
            <div className="flex items-start gap-3 p-3">
                <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold leading-5">{title}</div>
                    <div className="mt-1 text-xs [overflow-wrap:anywhere] text-[var(--app-hint)]">{body}</div>
                </div>
                {actionLink ?? (action ? <div className="flex shrink-0 flex-col items-end">
                    <button
                        type="button"
                        ref={actionRef}
                        className="min-h-8 shrink-0 rounded-md px-2 py-1 text-xs font-semibold text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] aria-disabled:opacity-70 [@media(pointer:coarse)]:min-h-11"
                        aria-disabled={actionDisabled || undefined}
                        aria-label={actionDisabled ? action.label : undefined}
                        onClick={handleAction}
                    >
                        {actionDisabled ? <LoaderIcon className="h-4 w-4 motion-safe:animate-spin" /> : action.label}
                    </button>
                    {secondaryAction ? <button
                        type="button"
                        className="min-h-8 rounded-md px-2 py-1 text-xs font-medium text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11"
                        onClick={event => { event.stopPropagation(); secondaryAction.onClick() }}
                    >{secondaryAction.label}</button> : null}
                </div> : null)}
                {onClose ? (
                    <button
                        type="button"
                        className="min-h-8 min-w-8 shrink-0 rounded-md text-xs text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
                        onClick={handleClose}
                        aria-label={closeLabel}
                    >
                        x
                    </button>
                ) : null}
            </div>
        </div>
    )
}
