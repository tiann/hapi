import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { DecryptedMessage } from '@/types/api'
import { isQueuedForInvocation } from '@/lib/messages'

/**
 * Per session, the moment its scheduled rows are judged against, and whoever is reading it.
 *
 * The thread and the pending panel each read the session's rows for themselves. Judged each by a
 * clock of its own, a message could be due by the one and still ahead by the other for a render,
 * and so be drawn in both places or in neither. One clock per session keeps them in step: it is
 * read through a store, so that no render mixes two values.
 */
type Clock = { now: number; listeners: Set<() => void> }

const clocks = new Map<string, Clock>()

function clockFor(sessionId: string): Clock {
    let clock = clocks.get(sessionId)
    if (!clock) {
        clock = { now: Date.now(), listeners: new Set() }
        clocks.set(sessionId, clock)
    }
    return clock
}

/** Moves the session's clock forward, never back. */
function advance(sessionId: string, now: number): void {
    const clock = clockFor(sessionId)
    if (now <= clock.now) return
    clock.now = now
    for (const listener of [...clock.listeners]) listener()
}

/** Test seam: every session is judged from the wall clock again. */
export function resetScheduledReleaseClocks(): void {
    clocks.clear()
}

/**
 * A clock for "is this scheduled message due yet", advanced only when one comes due.
 *
 * Rows are compared against a number rather than Date.now() so a render stays pure and memoizable.
 * The number moves when the earliest row still ahead reaches its time (the row then leaves the
 * scheduled list for the thread), and when a row arrives that is already due by the wall clock but
 * not by this one.
 */
export function useScheduledReleaseTick(sessionId: string, messages: readonly DecryptedMessage[]): number {
    const subscribe = useCallback((listener: () => void) => {
        const clock = clockFor(sessionId)
        clock.listeners.add(listener)
        return () => {
            clock.listeners.delete(listener)
        }
    }, [sessionId])
    const now = useSyncExternalStore(subscribe, () => clockFor(sessionId).now, () => 0)

    useEffect(() => {
        const wallClock = Date.now()
        let next: number | null = null
        for (const message of messages) {
            if (!isQueuedForInvocation(message) || message.scheduledAt == null) continue
            if (message.scheduledAt <= wallClock) {
                if (message.scheduledAt > now) advance(sessionId, wallClock)
            } else if (next === null || message.scheduledAt < next) {
                next = message.scheduledAt
            }
        }
        if (next === null) return
        const timer = setTimeout(() => advance(sessionId, Date.now()), next - wallClock + 50)
        return () => clearTimeout(timer)
    }, [sessionId, messages, now])

    return now
}
