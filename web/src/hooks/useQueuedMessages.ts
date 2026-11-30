import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { getMessageWindowState, subscribeMessageWindow } from '@/lib/message-window-store'
import { EMPTY_STATE } from '@/hooks/queries/useMessages'
import { useScheduledReleaseTick } from '@/hooks/useScheduledReleaseTick'
import { getAbortedSendsVersion, subscribeAbortedSends } from '@/lib/abortedSends'
import {
    forgetSettledInThread,
    isParkedScheduled,
    isWaitingForAgent,
    placeWaitingMessages,
    sortQueuedMessages,
    waitingRowKey,
    type WaitingPlacement,
} from '@/lib/pending-messages'

type RowSelector = (messages: readonly DecryptedMessage[], now: number, sessionId: string) => DecryptedMessage[]

function selectWaiting(messages: readonly DecryptedMessage[], now: number, sessionId: string): DecryptedMessage[] {
    return sortQueuedMessages(messages.filter((row) => isWaitingForAgent(row, now, sessionId)))
}

function selectParked(messages: readonly DecryptedMessage[], now: number, sessionId: string): DecryptedMessage[] {
    return sortQueuedMessages(messages.filter((row) => isParkedScheduled(row, now, sessionId)))
}

type WindowRows = {
    messages: readonly DecryptedMessage[]
    /** The moment scheduled rows are judged against. */
    now: number
}

/**
 * The session's message window: a new value whenever a row may move between the thread, the queue
 * panel and nowhere — the window changed, a send was cancelled in flight, or a scheduled row fell due.
 */
function useWindowRows(sessionId: string): WindowRows {
    const state = useSyncExternalStore(
        useCallback((listener) => subscribeMessageWindow(sessionId, listener), [sessionId]),
        useCallback(() => getMessageWindowState(sessionId), [sessionId]),
        () => EMPTY_STATE
    )
    const abortedSendsVersion = useSyncExternalStore(subscribeAbortedSends, getAbortedSendsVersion, getAbortedSendsVersion)
    // One clock for the session, read by the thread and the panel alike (see useScheduledReleaseTick).
    const now = useScheduledReleaseTick(sessionId, state.messages)
    return useMemo(() => ({ messages: state.messages, now }), [state, abortedSendsVersion, now])
}

/** The messages scheduled for a time still ahead: not sent yet, so only in the queue panel. */
export function useParkedScheduled(sessionId: string): DecryptedMessage[] {
    const window = useWindowRows(sessionId)
    return useMemo(() => selectParked(window.messages, window.now, sessionId), [window, sessionId])
}

/**
 * Where the messages waiting for the agent are drawn (the rule is `placeWaitingMessages`): at most
 * one in the thread, the rest in the queue panel above the composer. While the agent is working
 * the thread has none, unless a message it already showed is still waiting.
 *
 * The thread and the panel each read this for themselves; which rows the thread has shown is
 * remembered per session, so the two never disagree about a row.
 */
export function useWaitingPlacement(sessionId: string, agentBusy: boolean, threadAtTail = true): WaitingPlacement {
    const window = useWindowRows(sessionId)
    return useMemo(() => {
        const waiting = selectWaiting(window.messages, window.now, sessionId)
        const placement = placeWaitingMessages(waiting, agentBusy, sessionId, threadAtTail)
        const waitingKeys = new Set(waiting.map(waitingRowKey))
        forgetSettledInThread(sessionId, (key) => {
            if (waitingKeys.has(key)) return false
            // Only a row the window still holds, and no longer as a waiting one, is settled for
            // good; one it does not hold at all may be back next tick (a refused cancel puts it back).
            const row = window.messages.find((message) => waitingRowKey(message) === key)
            return row !== undefined && !isWaitingForAgent(row, window.now, sessionId)
        })
        return placement
    }, [window, agentBusy, sessionId, threadAtTail])
}
