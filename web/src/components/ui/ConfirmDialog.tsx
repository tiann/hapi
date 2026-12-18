import { useState, useEffect, useRef } from 'react'
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/use-translation'

type ConfirmDialogProps = {
    isOpen: boolean
    onClose: () => void
    title: string
    description: string
    /**
     * A neutral enumeration of facts the action touches, set apart from
     * `description`'s sentence so it's scannable rather than buried (e.g. the
     * real, distinct directories an "archive all" reaches). Not a warning —
     * no alarm styling, no claim that something is wrong, because the
     * caller usually cannot know that; it just surfaces the facts and lets
     * the operator judge them, the same way a legitimate case and a mistake
     * can look identical to the code but not to a human reading two paths.
     * Never disables confirm; it informs, it doesn't gate.
     */
    details?: string
    confirmLabel: string
    confirmingLabel: string
    onConfirm: () => Promise<void>
    isPending: boolean
    isConfirmDisabled?: boolean
    allowDismissWhilePending?: boolean
    /** Error-dialog mode: a single Retry action, dismissed via Esc/backdrop/X. */
    hideCancel?: boolean
    /** Stay open after a successful confirm (the caller unmounts or swaps the
     * dialog when the follow-up work completes). */
    keepOpenAfterConfirm?: boolean
    onBackgroundError?: (message: string) => void
    destructive?: boolean
    centerTitle?: boolean
}

export function ConfirmDialog(props: ConfirmDialogProps) {
    const { t } = useTranslation()
    const {
        isOpen,
        onClose,
        title,
        description,
        details,
        confirmLabel,
        confirmingLabel,
        onConfirm,
        isPending,
        isConfirmDisabled = false,
        allowDismissWhilePending = false,
        hideCancel = false,
        keepOpenAfterConfirm = false,
        onBackgroundError,
        destructive = false,
        centerTitle = false
    } = props

    const [error, setError] = useState<string | null>(null)
    const openRef = useRef(isOpen)
    openRef.current = isOpen
    useEffect(() => {
        openRef.current = isOpen
        return () => { openRef.current = false }
    }, [isOpen])

    // Clear error when dialog opens/closes
    useEffect(() => {
        if (isOpen) {
            setError(null)
        }
    }, [isOpen])

    const handleConfirm = async () => {
        setError(null)
        try {
            await onConfirm()
            if (!keepOpenAfterConfirm) onClose()
        } catch (err) {
            const message =
                err instanceof Error && err.message
                    ? err.message
                    : t('dialog.error.default')
            if (openRef.current) {
                setError(message)
            } else {
                onBackgroundError?.(message)
            }
        }
    }

    return (
        <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
            <DialogContent className="max-w-sm">
                <DialogHeader className={centerTitle ? 'pr-0' : undefined}>
                    <DialogTitle
                        className={centerTitle
                            ? 'min-h-6 px-10 text-center leading-6'
                            : undefined}
                    >
                        {title}
                    </DialogTitle>
                    <DialogDescription className="mt-2 whitespace-pre-line text-left">
                        {description}
                    </DialogDescription>
                </DialogHeader>

                {details ? (
                    <div className="mt-3 whitespace-pre-line rounded-md border border-[var(--app-border)] bg-[var(--app-subtle-bg)] p-3 text-sm text-[var(--app-fg)]">
                        {details}
                    </div>
                ) : null}

                {error ? (
                    <div className="mt-3 rounded-md bg-red-50 p-3 text-sm text-red-600 dark:bg-red-900/20 dark:text-red-400">
                        {error}
                    </div>
                ) : null}

                <div className="mt-4 flex gap-2 justify-end">
                    {hideCancel ? null : (
                        <Button
                            type="button"
                            variant="secondary"
                            onClick={onClose}
                            disabled={isPending && !allowDismissWhilePending}
                        >
                            {t(isPending && allowDismissWhilePending ? 'button.close' : 'button.cancel')}
                        </Button>
                    )}
                    <Button
                        type="button"
                        variant={destructive ? 'destructive' : 'secondary'}
                        onClick={handleConfirm}
                        disabled={isPending || isConfirmDisabled}
                    >
                        {isPending ? confirmingLabel : confirmLabel}
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    )
}
