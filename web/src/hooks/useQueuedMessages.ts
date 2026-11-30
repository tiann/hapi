import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { getMessageWindowState, subscribeMessageWindow } from '@/lib/message-window-store'
import { EMPTY_STATE } from '@/hooks/queries/useMessages'
import { useScheduledReleaseTick } from '@/hooks/useScheduledReleaseTick'
import { getAbortedSendsVersion, subscribeAbortedSends } from '@/lib/abortedSends'
import { isParkedScheduled, isWaitingForAgent, sortQueuedMessages } from '@/lib/pending-messages'

type RowSelector = (messages: readonly DecryptedMessage[], now: number, sessionId: string) => DecryptedMessage[]

function selectWaiting(messages: readonly DecryptedMessage[], now: number, sessionId: string): DecryptedMessage[] {
    return sortQueuedMessages(messages.filter((row) => isWaitingForAgent(row, now, sessionId)))
}

function selectParked(messages: readonly DecryptedMessage[], now: number, sessionId: string): DecryptedMessage[] {
    return sortQueuedMessages(messages.filter((row) => isParkedScheduled(row, now, sessionId)))
}

function useMessageRows(sessionId: string, select: RowSelector): DecryptedMessage[] {
    const state = useSyncExternalStore(
        useCallback((listener) => subscribeMessageWindow(sessionId, listener), [sessionId]),
        useCallback(() => getMessageWindowState(sessionId), [sessionId]),
        () => EMPTY_STATE
    )
    // A send cancelled in flight leaves this list without the window changing.
    const abortedSendsVersion = useSyncExternalStore(subscribeAbortedSends, getAbortedSendsVersion, getAbortedSendsVersion)
    // One clock for the session, read by the thread and the panel alike (see useScheduledReleaseTick).
    const now = useScheduledReleaseTick(sessionId, state.messages)
    return useMemo(() => select(state.messages, now, sessionId), [state, now, sessionId, abortedSendsVersion, select])
}

/**
 * Every message waiting for the agent, in the order it takes them — all of them drawn in the thread
 * (PendingUserMessages), from the moment each leaves the composer until the agent takes it. The first
 * in line is the one on its way into the agent now; whether the agent is working changes what a row
 * says, not where it is drawn.
 */
export function useWaitingMessages(sessionId: string): DecryptedMessage[] {
    return useMessageRows(sessionId, selectWaiting)
}

/** The messages scheduled for a time still ahead: not sent yet, so only in the pending panel. */
export function useParkedScheduled(sessionId: string): DecryptedMessage[] {
    return useMessageRows(sessionId, selectParked)
}
