import { ApiError, ApiTimeoutError, type ApiClient } from '@/api/client'
import { recoverWindowAfterGapResume } from '@/lib/message-window-store'
import { isRequestCancelled, requestFailureMessage } from '@/lib/requestFailure'

type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * The request the agent was waiting for is gone from the hub's record: it was answered already — by an
 * answer of this page's that never seemed to arrive — or the agent withdrew it.
 */
function requestIsGone(error: unknown): boolean {
    // A 409 is the request gone, unless it says the session itself is not running.
    return error instanceof ApiError && (error.status === 404 || (error.status === 409 && error.code !== 'session_inactive'))
}

/**
 * Whether the card the page still shows may be out of date. It is when the answer may have reached the
 * agent all the same: the page stopped waiting for the hub, or the line failed with the request on it;
 * the hub took it but its answer could not be read; the hub could not get the agent's acknowledgement
 * in time; or the request is gone. It is not when nothing came of the answer for a stated reason: the
 * hub says in so many words that nothing was asked of the agent — it is not connected, the session is
 * not running, or the agent refused the answer — or the page was not let ask at all.
 */
function cardMayBeStale(error: unknown): boolean {
    if (requestIsGone(error) || error instanceof ApiTimeoutError) return true
    if (error instanceof ApiError) {
        if (error.code === 'engine_unresponsive') return true
        return !(error.code === 'rpc_target_missing'
            || error.code === 'session_inactive'
            || error.status === 502
            || (error.status >= 400 && error.status < 500))
    }
    // What fetch says of a line that failed is a TypeError; a body that would not parse is a SyntaxError.
    return !isRequestCancelled(error) && (error instanceof TypeError || error instanceof SyntaxError)
}

/**
 * What to say in the card of a permission, a question or a request for input whose answer the hub did
 * not take — and, when the card may be out of date, the conversation is asked for again, so that a
 * request the agent no longer waits for leaves the thread instead of standing there as "waiting" over
 * a conversation that says it was answered.
 */
export function permissionReplyFailed(
    error: unknown,
    context: { api: ApiClient; sessionId: string; onDone: () => void },
    t: Translate
): string {
    if (cardMayBeStale(error)) {
        // The row of the request may have changed in place, behind the tail: the latest page is asked
        // for and what it holds replaces the page's copy of it. The session is asked for as well: what
        // waits for an answer is its count the status bar and the list show.
        void recoverWindowAfterGapResume(context.api, context.sessionId).catch(() => {})
        context.onDone()
    }
    if (requestIsGone(error)) return t('tool.requestGone')
    return requestFailureMessage(error, t('tool.requestFailed'), t)
}
