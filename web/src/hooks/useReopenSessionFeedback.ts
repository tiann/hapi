import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import { sessionReopenMutationKey, type useSessionActions } from '@/hooks/mutations/useSessionActions'
import { readSessionDetail } from '@/hooks/queries/useSession'
import { queryKeys } from '@/lib/query-keys'
import { formatReopenError, isReopenOutcomeUnknown } from '@/lib/reopenError'
import { useAddToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import { getLiveComposerDraft } from '@/hooks/useComposerDraft'
import { transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { getDraft } from '@/lib/composer-drafts'

// A background row can unmount and its mutation can expire before the next full resync.
type Recovery = {
    onRedirect: (id: string) => void
    onRemoved: (id: string) => void
    checkStatus: () => void
    cancel: () => void
}
const recoveries = new WeakMap<QueryClient, Map<string, Recovery>>()

export function clearReopenRecovery(client: QueryClient) {
    recoveries.get(client)?.forEach(record => record.cancel())
    recoveries.delete(client)
}

export function notifyReopenRedirect(client: QueryClient, id: string, targetId: string) {
    recoveries.get(client)?.forEach((record, source) => {
        if (source === id) record.onRedirect(targetId)
        else record.onRemoved(id)
    })
}

export function notifyReopenRemoval(client: QueryClient, id: string) {
    recoveries.get(client)?.forEach(record => record.onRemoved(id))
}

export function recheckReopensAfterGap(client: QueryClient) {
    recoveries.get(client)?.forEach(record => record.checkStatus())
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
        const records = recoveries.get(client) ?? new Map<string, Recovery>()
        recoveries.set(client, records)
        records.get(id)?.cancel()
        const isCurrent = () => records.get(id) === record
        const queryKey = queryKeys.session(id)
        const checkedRemovals = new Set<string>()
        let removedDuringRead: Set<string> | undefined
        let observedId = id
        let draftId = id
        let transfer = Promise.resolve()
        let redirectPending = false
        const onRedirect = (targetId: string) => {
            if (targetId === observedId && (removedDuringRead || retry !== undefined)) return
            observedId = targetId
            if (!dismissUnknown || targetId === draftId) return
            if (removedDuringRead) redirectPending = true
            else checkStatus()
        }
        // A proxy can fail before the merge, and SSE may miss the removal. Retry only reads.
        // Cover the POST timeout, including the Hub's 60s Cursor ACP readiness wait.
        const delays = [1_000, 4_000, 15_000, 20_000, 25_000, 45_000, 70_000]
        let retry: ReturnType<typeof setTimeout> | undefined
        let revision = 0
        // New evidence after polling ends gets two retries. Timers never refill the schedule.
        const checkStatus = () => {
            if (delays.length === 0) delays.push(1_000, 4_000)
            void verifyStatus()
        }
        const verifyStatus = async () => {
            clearTimeout(retry)
            retry = undefined
            if (!dismissUnknown || !isCurrent()) return
            removedDuringRead = new Set()
            redirectPending = false
            const read = ++revision
            try {
                const response = await readSessionDetail(client, id, () =>
                    api.getSession(id, { cache: 'no-store', signal: AbortSignal.timeout(10_000) }),
                    { trackReplacement: true })
                if (read !== revision || !isCurrent()) return
                const { session } = response
                if (!session.id) throw new TypeError('Invalid session detail')
                // The replacement ID was unknown when its removal or redirect arrived.
                if (removedDuringRead.has(session.id) && !checkedRemovals.has(session.id)) {
                    checkedRemovals.add(session.id)
                    checkStatus()
                    return
                }
                if (redirectPending && observedId !== session.id) {
                    checkStatus()
                    return
                }
                if (checkedRemovals.has(session.id)) throw new Error('Reopen target was removed')
                // Only a fresh Hub read selects the survivor. A route redirect can already be obsolete.
                if (session.id !== id && session.id !== draftId) {
                    const from = draftId
                    draftId = session.id
                    retargetSharePendingTransfer(from, draftId)
                    transfer = transfer.then(() => transferReopenDraft(from, session.id))
                }
                const meta = session.metadata
                if (session.active && session.id === draftId && meta?.lifecycleState !== 'archived'
                    && !meta?.codexResumePending && !meta?.piResumeAttempt && !meta?.ptyResumeAttempt) {
                    // Publish before awaiting storage so later live updates win during the handoff.
                    for (const alias of new Set([id, observedId, session.id])) {
                        const key = queryKeys.session(alias)
                        void client.cancelQueries({ queryKey: key, exact: true })
                        client.setQueryData(key, response)
                    }
                    await transfer
                    if (read !== revision || !isCurrent()) return
                    record.cancel()
                    showSuccess(session.id)
                    void client.invalidateQueries({ queryKey: queryKeys.sessions, exact: true })
                    return
                }
            } catch {
                // Keep the unknown result until a fresh detail read confirms activation.
            } finally {
                if (read === revision) removedDuringRead = undefined
            }
            if (read !== revision || !isCurrent()) return
            if (redirectPending) {
                redirectPending = false
                if (observedId !== draftId) {
                    checkStatus()
                    return
                }
            }
            const delay = delays.shift()
            if (delay !== undefined) retry = setTimeout(verifyStatus, delay)
        }
        const onRemoved = (removedId: string) => {
            if (!dismissUnknown || checkedRemovals.has(removedId)) return
            if (removedId !== id && removedId !== draftId) {
                removedDuringRead?.add(removedId)
                return
            }
            checkedRemovals.add(removedId)
            if (removedId !== id) observedId = removedId
            checkStatus()
        }
        const record: Recovery = {
            onRedirect, onRemoved, checkStatus,
            cancel() {
                clearTimeout(retry)
                dismissUnknown?.()
                records.delete(id)
            },
        }
        records.set(id, record)
        try {
            const result = await reopen()
            if (!isCurrent()) return
            if (result.sessionId !== id) {
                retargetSharePendingTransfer(id, result.sessionId)
                await onReplacement(result.sessionId)
                if (fromSidebar) void client.invalidateQueries({ queryKey: queryKeys.session(id), exact: true })
            }
            showSuccess(result.sessionId)
        } catch (error) {
            if (!isCurrent()) return
            const detail = formatReopenError(error)
            if (!isReopenOutcomeUnknown(error)) {
                addToast({ title: t('dialog.reopen.errorTitle'), body: `${title} · ${detail}`, sessionId: '', url: '' })
                return
            }
            let body = t('dialog.reopen.unconfirmedDescription')
            if (error instanceof ApiError && error.code === 'resume_failed') body = `${detail} · ${body}`
            dismissUnknown = addToast({ title: t('dialog.reopen.unconfirmed'), body: `${title} · ${body}`, sessionId: '', url: '' })
            void client.invalidateQueries({ queryKey: queryKeys.sessions, exact: true })
            checkStatus()
        } finally {
            if (!dismissUnknown && isCurrent()) record.cancel()
            dismiss()
        }
    }
}
