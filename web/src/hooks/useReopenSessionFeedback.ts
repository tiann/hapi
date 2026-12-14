import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import { sessionReopenMutationKey, type ReopenOptions, type useSessionActions } from '@/hooks/mutations/useSessionActions'
import { queryKeys } from '@/lib/query-keys'
import { formatReopenError, isReopenOutcomeUnknown } from '@/lib/reopenError'
import { useAddToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import { getLiveComposerDraft } from '@/hooks/useComposerDraft'
import { transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { getDraft } from '@/lib/composer-drafts'

function latestReopen(client: QueryClient, id: string) {
    const mutation = client.getMutationCache().findAll({ mutationKey: sessionReopenMutationKey(id), exact: true }).at(-1)
    return mutation?.state.variables as ReopenOptions | undefined
}

export function notifyReopenRedirect(client: QueryClient, id: string, targetId: string) {
    latestReopen(client, id)?.onRedirect(targetId)
}

export function notifyReopenRemoval(client: QueryClient, id: string) {
    latestReopen(client, id)?.onRemoved()
}

export async function transferReopenDraft(id: string, targetId: string) {
    let targetText: string | undefined
    await transferComposerDraftThenNavigate(id, targetId, () => {
        const composer = getLiveComposerDraft(targetId)
        composer?.restoreAttachments()
        if (!composer || composer.getText() !== targetText) return
        const draft = getDraft(targetId)
        if (draft !== targetText) composer.setText(draft)
    }, [], {
        preserveTargetAttachments: true,
        textOverride: source => {
            const target = getLiveComposerDraft(targetId)?.getText() ?? getDraft(targetId)
            targetText = target
            return source && target && source !== target ? `${target}\n\n${source}` : target || source
        },
    })
}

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
        // The detail redirect can arrive before or after a lost POST response.
        let redirectedId: string | undefined
        let uncertain = false
        const onRedirect = (targetId: string) => {
            if (redirectedId) return
            redirectedId = targetId
            if (uncertain) void transferReopenDraft(id, targetId)
        }
        const queryKey = queryKeys.session(id)
        const hasActiveDetail = () => client.getQueryCache().find({ queryKey, exact: true })?.isActive()
        const checkRedirect = async () => {
            try {
                const { session } = await api.getSession(id)
                if (session.id && session.id !== id) onRedirect(session.id)
            } catch {
                // Without a confirmed redirect the draft stays under its original ID.
            }
        }
        let checkedRemoval = false
        const onRemoved = () => {
            if (!uncertain || redirectedId || checkedRemoval || hasActiveDetail()) return
            checkedRemoval = true
            void checkRedirect()
        }
        try {
            const result = await reopen({ onRedirect, onRemoved })
            if (result.sessionId !== id) {
                retargetSharePendingTransfer(id, result.sessionId)
                await onReplacement(result.sessionId)
                if (fromSidebar) void client.invalidateQueries({ queryKey: queryKeys.session(id), exact: true })
            }
            addToast({ title: t('session.reopened.title'), body: title, url: '',
                sessionId: fromSidebar ? result.sessionId : '',
                sessionLinkLabel: fromSidebar ? t('session.action.enter') : undefined,
            })
        } catch (error) {
            uncertain = isReopenOutcomeUnknown(error)
            const detail = formatReopenError(error)
            let body = detail
            if (uncertain) {
                if (redirectedId) void transferReopenDraft(id, redirectedId)
                void client.invalidateQueries({ queryKey: queryKeys.sessions, exact: true })
                if (hasActiveDetail()) {
                    void client.invalidateQueries({ queryKey, exact: true })
                } else if (!redirectedId) {
                    void checkRedirect()
                }
                body = t('dialog.reopen.unconfirmedDescription')
                if (error instanceof ApiError && error.code === 'resume_failed') body = `${detail} · ${body}`
            }
            addToast({ title: t(uncertain ? 'dialog.reopen.unconfirmed' : 'dialog.reopen.errorTitle'),
                body: `${title} · ${body}`, sessionId: '', url: '',
            })
        } finally {
            dismiss()
        }
    }
}
