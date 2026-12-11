import { useQueryClient } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import { sessionReopenMutationKey, type useSessionActions } from '@/hooks/mutations/useSessionActions'
import { formatReopenError, isReopenOutcomeUnknown } from '@/lib/reopenError'
import { useAddToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'

export function useReopenSessionFeedback(api: ApiClient | null, id: string, title: string,
    reopen: ReturnType<typeof useSessionActions>['reopenSession']) {
    const client = useQueryClient()
    const addToast = useAddToast()
    const { t } = useTranslation()
    return async (options: { fromSidebar?: boolean; onReplacement: (id: string) => void | Promise<void> }) => {
        if (!api || client.isMutating({ mutationKey: sessionReopenMutationKey(id), exact: true })) return
        const { fromSidebar, onReplacement } = options
        const dismiss = addToast({ title: t('dialog.reopen.pending'), body: title, sessionId: '', url: '' }, null)
        if (!dismiss) return
        try {
            const result = await reopen({ fromSidebar })
            if (result.sessionId !== id) await onReplacement(result.sessionId)
            addToast({ title: t('session.reopened.title'), body: title, url: '',
                sessionId: fromSidebar ? result.sessionId : '',
                sessionLinkLabel: fromSidebar ? t('session.action.enter') : undefined,
            })
        } catch (error) {
            const uncertain = isReopenOutcomeUnknown(error)
            const detail = formatReopenError(error)
            let body = detail
            if (uncertain) {
                body = t('dialog.reopen.unconfirmedDescription')
                if (error instanceof ApiError && error.code === 'resume_failed') body = `${detail} · ${body}`
            }
            addToast({ title: t(uncertain ? 'dialog.reopen.unconfirmed' : 'dialog.reopen.errorTitle'),
                body, sessionId: '', url: '',
            })
        } finally {
            dismiss()
        }
    }
}
