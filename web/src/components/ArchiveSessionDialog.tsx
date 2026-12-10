import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useTranslation, type I18nContextValue } from '@/lib/use-translation'
import { useAddToast, type Toast } from '@/lib/toast-context'

type ArchiveSessionDialogProps = {
    isOpen: boolean
    onClose: () => void
    sessionId: string
    sessionName: string
    active: boolean
    onConfirm: () => Promise<void>
    onReopen?: () => void
    isPending: boolean
    isConfirmDisabled?: boolean
}

export function archiveSuccessToast(t: I18nContextValue['t'], sessionId: string, sessionName: string, onReopen?: () => void): Omit<Toast, 'id'> {
    return {
        title: t('session.archived.title'),
        body: sessionName,
        sessionId,
        url: '',
        explicitActions: true,
        action: onReopen ? { label: t('session.action.reopen'), onClick: onReopen } : undefined,
    }
}

export function archiveFailureToast(t: I18nContextValue['t'], sessionId: string, sessionName: string, message: string): Omit<Toast, 'id'> {
    return {
        title: t('dialog.archive.error'),
        body: `${sessionName} · ${message}`,
        sessionId,
        url: '',
        sessionLinkLabel: t('session.action.view'),
    }
}

export function ArchiveSessionDialog(props: ArchiveSessionDialogProps) {
    const { t } = useTranslation()
    const addToast = useAddToast()
    // Inactive SSE can arrive before the archive request has finished its
    // process checks. It is progress, not proof that cleanup succeeded.
    const confirmingCleanup = props.isPending && !props.active
    return (
        <ConfirmDialog
            isOpen={props.isOpen}
            onClose={props.onClose}
            title={t('dialog.archive.title')}
            description={confirmingCleanup
                ? t('dialog.archive.cleanupDescription')
                : props.isPending
                    ? t('dialog.archive.pendingDescription')
                    : t('dialog.archive.description', { name: props.sessionName })}
            confirmLabel={t('dialog.archive.confirm')}
            confirmingLabel={t(confirmingCleanup ? 'dialog.archive.cleaning' : 'dialog.archive.confirming')}
            onConfirm={async () => {
                await props.onConfirm()
                addToast(archiveSuccessToast(t, props.sessionId, props.sessionName, props.onReopen))
            }}
            isPending={props.isPending}
            isConfirmDisabled={props.isConfirmDisabled}
            allowDismissWhilePending
            onBackgroundError={(message) => addToast(archiveFailureToast(t, props.sessionId, props.sessionName, message))}
            destructive
            centerTitle
        />
    )
}
