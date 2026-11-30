import type { DecryptedMessage } from '@/types/api'
import { isQueuedForInvocation } from '@/lib/messages'
import { isSendAborted } from '@/lib/abortedSends'

/**
 * Orders queued messages so the list reads top-down as a single timeline:
 *   1. Immediate-queued messages first, in the order the agent will take them.
 *   2. Scheduled messages after, ordered by their fire time (soonest first).
 *
 * Without this the list follows insertion order, which mixes immediate and
 * scheduled rows arbitrarily and makes the "what fires next" question
 * harder to answer at a glance.
 */
export function sortQueuedMessages(msgs: DecryptedMessage[]): DecryptedMessage[] {
    return [...msgs].sort((a, b) => {
        const aSched = a.scheduledAt != null
        const bSched = b.scheduledAt != null
        if (aSched !== bSched) return aSched ? 1 : -1
        // Both scheduledAt values are non-null here (aSched && bSched is true above).
        if (aSched && bSched) return a.scheduledAt! - b.scheduledAt!
        return compareTurnOrder(a, b)
    })
}

/**
 * The order the agent takes waiting messages in: the order they reached the hub.
 *
 * A row the hub has carries the sequence number it was given there. One still on this device has
 * none: it was typed behind the others, so it comes after them whatever the clocks say. By
 * creation time alone it would jump the queue: the first message's request can still be on its
 * way when the second is typed, and the hub stamps the first with the later time.
 */
function compareTurnOrder(a: DecryptedMessage, b: DecryptedMessage): number {
    const aSeq = a.seq ?? null
    const bSeq = b.seq ?? null
    if (aSeq !== null && bSeq !== null) return aSeq !== bSeq ? aSeq - bSeq : (a.createdAt ?? 0) - (b.createdAt ?? 0)
    if (aSeq !== bSeq) return aSeq === null ? 1 : -1
    return (a.createdAt ?? 0) - (b.createdAt ?? 0)
}

/**
 * A queued row whose time has not come yet: it has not been sent.
 */
export function isScheduledForLater(msg: DecryptedMessage, now: number): boolean {
    return isQueuedForInvocation(msg) && msg.scheduledAt != null && msg.scheduledAt > now
}

/**
 * A queued row the queue panel above the composer holds on to: due at a time still ahead, not
 * dismissed, and not a send the user cancelled while it was in flight.
 */
export function isParkedScheduled(msg: DecryptedMessage, now: number, sessionId: string): boolean {
    return isScheduledForLater(msg, now) && !msg.queueDismissed && !isSendAborted(sessionId, msg.localId)
}

/**
 * A queued row that is waiting for the agent: sent now or at a time that has passed, not
 * dismissed, and not a send the user cancelled while it was in flight. Where such a row is drawn
 * is `placeWaitingMessages`' to say: the thread for the one on its way while the agent is free,
 * the queue panel for the rest.
 */
export function isWaitingForAgent(msg: DecryptedMessage, now: number, sessionId: string): boolean {
    return isQueuedForInvocation(msg)
        && !isScheduledForLater(msg, now)
        && !msg.queueDismissed
        && !isSendAborted(sessionId, msg.localId)
}

/** The earliest moment a queued row of this list is due, or null when none is still ahead. */
export function nextScheduledRelease(messages: readonly DecryptedMessage[], now: number): number | null {
    let next: number | null = null
    for (const message of messages) {
        if (message.scheduledAt == null || !isQueuedForInvocation(message)) continue
        if (message.scheduledAt > now && (next === null || message.scheduledAt < next)) next = message.scheduledAt
    }
    return next
}

export function waitingRowKey(row: DecryptedMessage): string {
    return row.localId ?? row.id
}

/**
 * Per session, the waiting rows that have been drawn in the thread and are not known to be settled,
 * oldest first.
 */
const inThread = new Map<string, Set<string>>()

/** A row is taken or fails within moments; this only keeps the set from growing for ever. */
const IN_THREAD_KEEP = 32

/** Whether this waiting row has already been drawn in the thread of its session. */
export function hasRisenIntoThread(sessionId: string, key: string): boolean {
    return inThread.get(sessionId)?.has(key) ?? false
}

/** Notes that this row is drawn in the thread of its session, so it stays there while it waits. */
export function rememberInThread(sessionId: string, key: string): void {
    const keys = inThread.get(sessionId) ?? new Set<string>()
    keys.delete(key)
    keys.add(key)
    while (keys.size > IN_THREAD_KEEP) {
        const oldest = keys.values().next().value
        if (oldest === undefined) break
        keys.delete(oldest)
    }
    inThread.set(sessionId, keys)
}

/** Per session, the key of the row the thread shows now, for as long as that row waits. */
const occupant = new Map<string, string>()

/** A row that is settled for good (taken, or failed) is not waiting any more, so it is forgotten. */
export function forgetSettledInThread(sessionId: string, isSettled: (key: string) => boolean): void {
    const keys = inThread.get(sessionId)
    if (keys) {
        for (const key of keys) {
            if (isSettled(key)) keys.delete(key)
        }
        if (keys.size === 0) inThread.delete(sessionId)
    }
    const shown = occupant.get(sessionId)
    if (shown !== undefined && !keys?.has(shown)) occupant.delete(sessionId)
}

/** Back to nothing drawn anywhere: what a test starts from, between its cases. */
export function resetWaitingPlacement(): void {
    inThread.clear()
    occupant.clear()
}

export type WaitingPlacement = {
    /** The message in the thread, after the thread's own messages; null while the agent is busy. */
    inThread: DecryptedMessage | null
    /** What waits in the queue panel above the composer. */
    inPanel: DecryptedMessage[]
}

/**
 * Where the messages waiting for the agent are drawn.
 *
 * The thread shows a sent message at once only when the agent is free to take it: that is what
 * makes it the last thing said, on its way into the agent's next answer. While the agent is
 * working, a message sent now is not going anywhere until the turn ends, so it is not drawn in the
 * thread: it waits in the queue panel with the others, and rises into the thread if the agent
 * turns free before taking it.
 *
 * A message already in the thread stays there until the agent takes it, whatever the agent does in
 * the meantime. It went up when the agent was free, and the hub reports a session as thinking from
 * the moment a prompt is queued on it (`markMessageQueued`, a grace that lasts until the CLI has
 * taken the prompt), so without this every message would drop out of the thread the instant its
 * request reached the hub. Each session remembers the rows it has drawn (a row is forgotten once it
 * is taken or has failed), so the thread and the panel, which read the same list separately, always
 * agree on where a row is.
 *
 * Which row the thread keeps is decided by what it shows, not by a place in the order. A failed
 * bubble retried from the thread is remembered for it like any row shown there; still on this
 * device, it has no sequence number and sorts after the rows the hub holds, so looked up as "the
 * first" it would drop into the panel behind a message queued after it.
 *
 * The row shown is itself remembered (the session's occupant) and keeps its place while it waits,
 * wherever it sorts: a retried row that sorts ahead of it — an older failure, retried while a new
 * send is on its way — waits in the panel until the place is free, and claims it then.
 *
 * `threadAtTail`, false while the thread shows an older part of the conversation, with newer
 * messages not loaded (a search result, a page loaded upwards): a message waiting for the agent is
 * then not the next thing said there, and none is drawn in the thread. What waits is in the panel,
 * and the thread's place is left as it was, for when the thread is at its end again.
 */
export function placeWaitingMessages(
    waiting: readonly DecryptedMessage[],
    agentBusy: boolean,
    sessionId: string,
    threadAtTail = true,
): WaitingPlacement {
    if (!threadAtTail) return { inThread: null, inPanel: [...waiting] }
    // The occupant, if it still waits: once it does not, its time in the thread is over.
    const shownKey = occupant.get(sessionId)
    let shown = shownKey === undefined ? undefined : waiting.find((row) => waitingRowKey(row) === shownKey)
    if (shownKey !== undefined && !shown) occupant.delete(sessionId)
    if (!shown) {
        // The place is free: a row remembered for the thread claims it, the first in order if there
        // are several; otherwise the first waiting message, and only while the agent can take it.
        const remembered = waiting.find((row) => hasRisenIntoThread(sessionId, waitingRowKey(row)))
        shown = remembered ?? (agentBusy ? undefined : waiting[0])
        if (!shown) return { inThread: null, inPanel: [...waiting] }
    }
    occupant.set(sessionId, waitingRowKey(shown))
    rememberInThread(sessionId, waitingRowKey(shown))
    return { inThread: shown, inPanel: waiting.filter((row) => row !== shown) }
}
