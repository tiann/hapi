import { useEffect, useSyncExternalStore } from 'react'
import type { ApiClient } from '@/api/client'
import { getAbortedSendSessions, listUnsettledAbortedSends, pruneAbortedSends, subscribeAbortedSends } from '@/lib/abortedSends'
import { useAbortedSendReconciler, type AbortedSendProbeTiming } from '@/hooks/mutations/useAbortedSendReconciler'

const NO_SESSIONS: string[] = []

/**
 * Settles the sends the user cancelled while their POST was in flight, of every session that has
 * one, for as long as the app is open.
 *
 * This used to be the open session's own (one reconciler per session page), so leaving a chat with
 * a cancel still unsettled stopped watching it: the hub could then queue and deliver a message the
 * user had cancelled, unless they came back to that chat in time. One reconciler per session with a
 * send to settle, keyed by the session and mounted with the app, outlives the chat it belongs to.
 */
export function AbortedSendReconciler(props: { api: ApiClient | null; timing?: AbortedSendProbeTiming }) {
    const sessions = useSyncExternalStore(subscribeAbortedSends, getAbortedSendSessions, () => NO_SESSIONS)
    // Entries too old to matter are dropped in an effect: the list above is read while rendering.
    useEffect(() => { pruneAbortedSends() }, [sessions])
    useLastWord(props.api)
    return sessions.map((sessionId) => <SessionReconciler key={sessionId} api={props.api} sessionId={sessionId} timing={props.timing} />)
}

function SessionReconciler(props: { api: ApiClient | null; sessionId: string; timing?: AbortedSendProbeTiming }) {
    useAbortedSendReconciler(props.api, props.sessionId, props.timing)
    return null
}

/**
 * The page is going away — closed, reloaded, or put behind other apps from where it may never come
 * back — while a cancel is still unsettled. Nothing would then be left to ask the hub about it in
 * the reconciler's own time, and the message the user cancelled would go out once the hub came to
 * it: the next opening of the app could only report it as too late.
 *
 * So, at the moment of leaving, the hub is told of every send still unsettled, one request each,
 * which outlives the page (keepalive): a row of that local id, if the hub holds one, is dropped
 * where it stands — unless the hub cannot make out whether the agent had it, when the row is left
 * with the user to resolve, as for any request the page makes on its own. The answer is for nobody
 * — nothing is waited on here and nothing is settled:
 * the ledger keeps its entries, and the next opening settles them as ever, with their notices.
 * A request the hub has not made a row of yet is reached as well: the hub remembers a cancel that
 * comes before its message, and does not take that message in when the request lands.
 */
function useLastWord(api: ApiClient | null): void {
    useEffect(() => {
        if (!api) return
        const tellTheHub = () => {
            for (const entry of listUnsettledAbortedSends()) {
                try {
                    void api.cancelMessage(entry.sessionId, entry.localId, { automatic: true }).catch(() => {
                        // Not answered, or the hub has no such row: nothing more can be done from a
                        // page that is going away.
                    })
                } catch {
                    // The same.
                }
            }
        }
        const onVisibilityChange = () => {
            // On a phone this is the usual way of leaving: the app is swiped away, and the page gets
            // no further moment.
            if (document.visibilityState === 'hidden') tellTheHub()
        }
        window.addEventListener('pagehide', tellTheHub)
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
            window.removeEventListener('pagehide', tellTheHub)
            document.removeEventListener('visibilitychange', onVisibilityChange)
        }
    }, [api])
}
