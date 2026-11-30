import { useEffect, useSyncExternalStore } from 'react'
import type { ApiClient } from '@/api/client'
import { getAbortedSendSessions, pruneAbortedSends, subscribeAbortedSends } from '@/lib/abortedSends'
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
    return sessions.map((sessionId) => <SessionReconciler key={sessionId} api={props.api} sessionId={sessionId} timing={props.timing} />)
}

function SessionReconciler(props: { api: ApiClient | null; sessionId: string; timing?: AbortedSendProbeTiming }) {
    useAbortedSendReconciler(props.api, props.sessionId, props.timing)
    return null
}
