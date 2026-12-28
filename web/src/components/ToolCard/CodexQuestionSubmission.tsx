import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ApiError } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import type { SessionResponse } from '@/types/api'
import type { ChatToolCall } from '@/chat/types'
import type { RequestUserInputAnswers } from './requestUserInput'

export type CodexQuestionSubmission =
    | { status: 'answered'; answers: RequestUserInputAnswers }
    | { status: 'dismissed' }
    | { status: 'missing' }

type Receipt = { requestId: string; instanceId: string; submission: CodexQuestionSubmission }
type SessionSubmissions = Map<string, Receipt>

type ClearListener = (sessionId: string) => void
const clearListeners = new Set<ClearListener>()

/** Forget local answer receipts for a session that no longer exists. */
export function clearCodexQuestionReceipts(sessionId: string): void {
    for (const listener of clearListeners) listener(sessionId)
}

// Key both parts so a late reply for a superseded issuance cannot overwrite the current one.
function receiptKey(requestId: string, instanceId: string): string {
    return JSON.stringify([requestId, instanceId])
}

const SubmissionContext = createContext<{
    sessions: ReadonlyMap<string, SessionSubmissions>
    record: (sessionId: string, id: string, instanceId: string, submission: CodexQuestionSubmission) => void
} | null>(null)

export function CodexQuestionSubmissionProvider({ children }: { children: ReactNode }) {
    const queryClient = useQueryClient()
    const [sessions, setSessions] = useState<ReadonlyMap<string, SessionSubmissions>>(() => new Map())
    const record = useCallback((sessionId: string, id: string, instanceId: string, submission: CodexQuestionSubmission) => {
        const detail = queryClient.getQueryData<SessionResponse>(queryKeys.session(sessionId))
        // A redirected detail GET lands under the original query key but
        // carries the survivor's id (FOLLOW_SESSION_REDIRECTS_HEADER): the
        // old session was merged away, so a late acknowledgement for it must
        // not recreate receipts even when the survivor state lists the same
        // request id.
        if (detail && detail.session.id !== sessionId) return
        if (detail?.session.agentState?.requests?.[id]?.instanceId !== instanceId) return

        const key = receiptKey(id, instanceId)
        setSessions(current => {
            const receipts = current.get(sessionId)
            const previous = receipts?.get(key)?.submission
            if (submission.status === 'missing' && previous && previous.status !== 'missing') return current

            const next = new Map(receipts).set(key, { requestId: id, instanceId, submission })
            return new Map(current).set(sessionId, next)
        })
    }, [queryClient])

    useEffect(() => queryClient.getQueryCache().subscribe(event => {
        const [scope, sessionId, ...rest] = event.query.queryKey
        if (scope !== queryKeys.sessionDetails[0] || typeof sessionId !== 'string' || rest.length) return
        if (event.type !== 'updated') return
        if (event.action.type === 'error') {
            // A missed removal event can leave a receipt behind after the chat
            // unmounts. Only the hub's own `Session not found` 404 (see
            // hub/src/web/routes/guards.ts) proves the session is gone: a proxy
            // or tunnel 404 with a foreign body would otherwise reopen an
            // answered form. Network/5xx failures and evictions keep receipts.
            if (event.action.error instanceof ApiError
                && event.action.error.status === 404
                && event.action.error.code === 'Session not found') {
                clearCodexQuestionReceipts(sessionId)
            }
            return
        }
        if (event.action.type !== 'success') return
        const detail = event.query.state.data as SessionResponse | undefined
        // A redirected detail GET (FOLLOW_SESSION_REDIRECTS_HEADER) lands
        // under the original query key but carries the survivor's id: the
        // old session was merged away, so its receipts no longer apply even
        // when the survivor state lists requests under the same ids.
        if (detail && detail.session.id !== sessionId) {
            clearCodexQuestionReceipts(sessionId)
            return
        }
        const agentState = detail?.session.agentState
        if (!agentState) return

        setSessions(current => {
            const receipts = current.get(sessionId)
            if (!receipts) return current
            const remaining = [...receipts].filter(([, receipt]) =>
                agentState.requests?.[receipt.requestId]?.instanceId === receipt.instanceId
            )
            if (remaining.length === receipts.size) return current
            const next = new Map(current)
            if (remaining.length) next.set(sessionId, new Map(remaining))
            else next.delete(sessionId)
            return next
        })
    }), [queryClient])

    // Deletion and hub removal are explicit: an ordinary query eviction says
    // nothing about the answer and must keep the receipt.
    useEffect(() => {
        const clear = (sessionId: string) => setSessions(current => {
            if (!current.has(sessionId)) return current
            const next = new Map(current)
            next.delete(sessionId)
            return next
        })
        clearListeners.add(clear)
        return () => { clearListeners.delete(clear) }
    }, [])

    return <SubmissionContext.Provider value={{ sessions, record }}>{children}</SubmissionContext.Provider>
}

export function useCodexQuestionSubmission(sessionId: string) {
    const context = useContext(SubmissionContext)
    return { submissions: context?.sessions.get(sessionId), record: context?.record }
}

export function getCodexQuestionSubmission(submissions: SessionSubmissions | undefined, id: string, instanceId: string | undefined) {
    return instanceId ? submissions?.get(receiptKey(id, instanceId))?.submission : undefined
}

export function isHiddenCodexQuestionSubmission(status: CodexQuestionSubmission['status'] | undefined): boolean {
    return status === 'dismissed' || status === 'missing'
}

/** Keep the local receipt until agentState stops advertising the request. */
export function applyCodexQuestionSubmission(tool: ChatToolCall, submission: CodexQuestionSubmission): ChatToolCall {
    if (!tool.permission || tool.permission.status !== 'pending') return tool
    if (submission.status === 'missing') return { ...tool, permission: undefined }
    if (submission.status === 'dismissed') {
        return { ...tool, permission: { ...tool.permission, status: 'canceled' } }
    }
    return {
        ...tool,
        permission: { ...tool.permission, status: 'resolved', answers: submission.answers, answerSubmitted: true }
    }
}
