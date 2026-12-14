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

export function recheckReopensAfterGap(client: QueryClient) {
    const failed = client.getMutationCache().findAll({ mutationKey: sessionReopenMutationKey(), status: 'error' })
    for (const mutation of failed) {
        const options = mutation.state.variables as ReopenOptions | undefined
        options?.onResync()
    }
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
        const showSuccess = (sessionId: string) => addToast({
            title: t('session.reopened.title'), body: title, url: '',
            sessionId: fromSidebar ? sessionId : '',
            sessionLinkLabel: fromSidebar ? t('session.action.enter') : undefined,
        })
        let dismissUnknown: (() => void) | undefined
        let redirectedId: string | undefined
        let transfer: Promise<void> | undefined
        const handoff = async (targetId: string, recovered: boolean) => {
            retargetSharePendingTransfer(id, targetId)
            if (recovered) await transferReopenDraft(id, targetId)
            else await onReplacement(targetId)
        }
        const onRedirect = (targetId: string) => {
            redirectedId ??= targetId
            if (dismissUnknown) transfer ??= handoff(redirectedId, true)
        }
        const queryKey = queryKeys.session(id)
        const isCurrent = () => latestReopen(client, id)?.onRedirect === onRedirect
        // A proxy can fail before the merge, and SSE may miss the removal. Retry only reads.
        // Cover the POST timeout, including the Hub's 60s Cursor ACP readiness wait.
        const delays = [1_000, 4_000, 15_000, 20_000, 25_000, 45_000, 70_000]
        let retry: ReturnType<typeof setTimeout> | undefined
        let revision = 0
        const checkStatus = async () => {
            clearTimeout(retry)
            if (!dismissUnknown || !isCurrent()) return
            const read = ++revision
            try {
                const { session } = await api.getSession(id, { cache: 'no-store', signal: AbortSignal.timeout(10_000) })
                if (read !== revision || !isCurrent()) return
                if (session.id && session.id !== id) onRedirect(session.id)
                const meta = session.metadata
                if (session.active && session.id === (redirectedId ?? id) && meta?.lifecycleState !== 'archived'
                    && !meta?.codexResumePending && !meta?.piResumeAttempt && !meta?.ptyResumeAttempt) {
                    await transfer
                    if (read !== revision || !isCurrent()) return
                    dismissUnknown()
                    dismissUnknown = undefined
                    void client.invalidateQueries({ queryKey, exact: true })
                    showSuccess(session.id)
                    void client.invalidateQueries({ queryKey: queryKeys.sessions, exact: true })
                    return
                }
            } catch {
                // Keep the unknown result until a fresh detail read confirms activation.
            }
            if (read !== revision) return
            const delay = delays.shift()
            if (delay !== undefined) retry = setTimeout(checkStatus, delay)
        }
        let checkedRemoval = false
        const onRemoved = () => {
            if (!dismissUnknown || redirectedId || checkedRemoval) return
            checkedRemoval = true
            void checkStatus()
        }
        try {
            const result = await reopen({ onRedirect, onRemoved, onResync: checkStatus })
            if (result.sessionId !== id) {
                await handoff(result.sessionId, false)
                if (fromSidebar) void client.invalidateQueries({ queryKey: queryKeys.session(id), exact: true })
            }
            showSuccess(result.sessionId)
        } catch (error) {
            const detail = formatReopenError(error)
            if (!isReopenOutcomeUnknown(error)) {
                addToast({ title: t('dialog.reopen.errorTitle'), body: `${title} · ${detail}`, sessionId: '', url: '' })
                return
            }
            let body = t('dialog.reopen.unconfirmedDescription')
            if (error instanceof ApiError && error.code === 'resume_failed') body = `${detail} · ${body}`
            dismissUnknown = addToast({ title: t('dialog.reopen.unconfirmed'), body: `${title} · ${body}`, sessionId: '', url: '' })
            if (redirectedId) onRedirect(redirectedId)
            void client.invalidateQueries({ queryKey: queryKeys.sessions, exact: true })
            void client.invalidateQueries({ queryKey, exact: true })
            void checkStatus()
        } finally {
            dismiss()
        }
    }
}
