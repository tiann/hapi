import { beforeEach, describe, expect, it } from 'vitest'
import type { DecryptedMessage } from '@/types/api'
import { markSendAborted, resetAbortedSends } from '@/lib/abortedSends'
import {
    forgetSettledInThread,
    isParkedScheduled,
    isScheduledForLater,
    isWaitingForAgent,
    nextScheduledRelease,
    placeWaitingMessages,
    rememberInThread,
    resetWaitingPlacement,
    sortQueuedMessages,
} from './pending-messages'

function row(id: string, overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id,
        localId: `local-${id}`,
        createdAt: 1000,
        seq: 1,
        invokedAt: null,
        content: { role: 'user', content: { type: 'text', text: id } },
        ...overrides,
    } as DecryptedMessage
}

describe('isScheduledForLater', () => {
    const now = 50_000
    it('is true only for a queued row due after now', () => {
        expect(isScheduledForLater(row('ahead', { scheduledAt: now + 1 }), now)).toBe(true)
        expect(isScheduledForLater(row('due', { scheduledAt: now }), now)).toBe(false)
        expect(isScheduledForLater(row('past', { scheduledAt: now - 1 }), now)).toBe(false)
        expect(isScheduledForLater(row('now', { scheduledAt: null }), now)).toBe(false)
    })

    it('is false for a row that is not waiting for the agent', () => {
        expect(isScheduledForLater(row('taken', { scheduledAt: now + 1, invokedAt: 10 }), now)).toBe(false)
        expect(isScheduledForLater(row('failed', { scheduledAt: now + 1, status: 'failed' }), now)).toBe(false)
    })
})

describe('isParkedScheduled and isWaitingForAgent', () => {
    const now = 50_000
    const sessionId = 'session-1'

    it('splits the queued rows by whether their time has come', () => {
        const ahead = row('ahead', { scheduledAt: now + 1 })
        const due = row('due', { scheduledAt: now - 1 })
        const sentNow = row('sent-now')
        expect(isParkedScheduled(ahead, now, sessionId)).toBe(true)
        expect(isWaitingForAgent(ahead, now, sessionId)).toBe(false)
        expect(isParkedScheduled(due, now, sessionId)).toBe(false)
        expect(isWaitingForAgent(due, now, sessionId)).toBe(true)
        expect(isWaitingForAgent(sentNow, now, sessionId)).toBe(true)
    })

    it('leaves out a row the user dismissed and a send cancelled in flight', () => {
        const dismissed = row('dismissed', { queueDismissed: true })
        expect(isWaitingForAgent(dismissed, now, sessionId)).toBe(false)
        expect(isParkedScheduled(row('dismissed-later', { scheduledAt: now + 1, queueDismissed: true }), now, sessionId)).toBe(false)

        const cancelled = row('cancelled', { localId: 'local-cancelled' })
        markSendAborted(sessionId, 'local-cancelled')
        try {
            expect(isWaitingForAgent(cancelled, now, sessionId)).toBe(false)
            expect(isParkedScheduled(row('cancelled-later', { scheduledAt: now + 1, localId: 'local-cancelled' }), now, sessionId)).toBe(false)
            // In another session the same local id is another message.
            expect(isWaitingForAgent(cancelled, now, 'session-2')).toBe(true)
        } finally {
            resetAbortedSends()
        }
    })

    it('never counts a row the agent already has, or one that failed', () => {
        expect(isWaitingForAgent(row('taken', { invokedAt: 10 }), now, sessionId)).toBe(false)
        expect(isWaitingForAgent(row('failed', { status: 'failed' }), now, sessionId)).toBe(false)
    })
})

describe('nextScheduledRelease', () => {
    it('is the earliest time a queued row is still due at, or null', () => {
        const now = 50_000
        expect(nextScheduledRelease([], now)).toBeNull()
        expect(nextScheduledRelease([row('a'), row('b', { scheduledAt: now - 5 })], now)).toBeNull()
        expect(nextScheduledRelease([
            row('later', { scheduledAt: now + 9_000 }),
            row('sooner', { scheduledAt: now + 1_000 }),
            // A scheduled row the agent already took is not waiting for anything.
            row('taken', { scheduledAt: now + 500, invokedAt: 10 }),
        ], now)).toBe(now + 1_000)
    })
})

describe('sortQueuedMessages', () => {
    const make = (id: string, createdAt: number, scheduledAt: number | null = null) =>
        row(id, { createdAt, scheduledAt })

    it('places immediate-queued messages before scheduled ones', () => {
        const a = make('a-immediate', 1000)
        const b = make('b-scheduled-soon', 500, Date.now() + 60_000)
        expect(sortQueuedMessages([b, a]).map((m) => m.id)).toEqual(['a-immediate', 'b-scheduled-soon'])
    })

    it('orders immediate-queued messages by createdAt ascending', () => {
        const older = make('older', 1000)
        const newer = make('newer', 2000)
        expect(sortQueuedMessages([newer, older]).map((m) => m.id)).toEqual(['older', 'newer'])
    })

    it('orders scheduled messages by scheduledAt ascending (soonest first)', () => {
        const later = make('fires-later', 1000, 10_000)
        const sooner = make('fires-sooner', 2000, 5_000)
        expect(sortQueuedMessages([later, sooner]).map((m) => m.id)).toEqual(['fires-sooner', 'fires-later'])
    })

    it('takes waiting messages in the order they reached the hub, whatever the clocks say', () => {
        // The first message's request was still on its way when the second was typed, so the hub
        // stamped the first with the later time; the second has not reached the hub at all yet.
        const first = row('first', { seq: 41, createdAt: 5_000 })
        const second = row('second', { seq: null, createdAt: 4_000 })
        expect(sortQueuedMessages([second, first]).map((m) => m.id)).toEqual(['first', 'second'])

        // Both on the hub: in the order it will hand them over.
        const third = row('third', { seq: 42, createdAt: 4_500 })
        expect(sortQueuedMessages([third, second, first]).map((m) => m.id)).toEqual(['first', 'third', 'second'])

        // Neither there yet: in the order they were typed.
        const typed = row('typed', { seq: null, createdAt: 6_000 })
        expect(sortQueuedMessages([typed, second]).map((m) => m.id)).toEqual(['second', 'typed'])
    })

    it('combined: immediate first, then scheduled in fire-time order', () => {
        const im1 = make('im1', 1000)
        const im2 = make('im2', 2000)
        const sched1 = make('sched-near', 500, 5_000)
        const sched2 = make('sched-far', 600, 10_000)
        expect(sortQueuedMessages([sched2, im2, sched1, im1]).map((m) => m.id)).toEqual(['im1', 'im2', 'sched-near', 'sched-far'])
    })
})

describe('placeWaitingMessages', () => {
    const sessionId = 'placement-session'
    const ids = (rows: DecryptedMessage[]) => rows.map((message) => message.id)
    const keys = (rows: DecryptedMessage[]) => new Set(rows.map((message) => message.localId))
    const first = row('first', { seq: 1 })
    const second = row('second', { seq: 2 })
    beforeEach(() => resetWaitingPlacement())

    it('while the agent is free, the first waiting message is in the thread and the rest in the panel', () => {
        expect(placeWaitingMessages([first, second], false, sessionId)).toEqual({ inThread: first, inPanel: [second] })
        expect(placeWaitingMessages([], false, sessionId)).toEqual({ inThread: null, inPanel: [] })
    })

    it('while the agent is working, every waiting message is in the panel: none is on its way into the thread', () => {
        expect(placeWaitingMessages([first, second], true, sessionId)).toEqual({ inThread: null, inPanel: [first, second] })
        expect(placeWaitingMessages([first], true, sessionId)).toEqual({ inThread: null, inPanel: [first] })
    })

    it('rises into the thread once the agent is free, and stays there when the agent turns busy again', () => {
        expect(placeWaitingMessages([first], true, sessionId).inThread).toBeNull()
        expect(placeWaitingMessages([first], false, sessionId).inThread).toBe(first)
        // Its own send is usually what starts the agent working.
        const kept = placeWaitingMessages([first, second], true, sessionId)
        expect(kept.inThread).toBe(first)
        expect(ids(kept.inPanel)).toEqual(['second'])
    })

    it('is remembered per session', () => {
        placeWaitingMessages([first], false, sessionId)
        expect(placeWaitingMessages([first], true, 'another-session').inThread).toBeNull()
    })

    it('keeps in the thread a row it has shown, though a row the hub holds sorts ahead of it', () => {
        const sessionId = 'session-1'
        // A failed bubble retried from the thread: still on this device, so it has no sequence
        // number, while a message the hub holds waits its turn.
        const hubRow = row('hub', { seq: 4, createdAt: 1_000 })
        const retry = row('retry', { seq: null, createdAt: 500, status: 'sending' })
        const waiting = sortQueuedMessages([retry, hubRow])
        expect(waiting.map((message) => message.id)).toEqual(['hub', 'retry'])
        // Nothing of the thread's yet: the agent is working, and both are the panel's.
        expect(placeWaitingMessages(waiting, true, sessionId)).toEqual({ inThread: null, inPanel: [hubRow, retry] })
        // Retried from the thread, the row is the thread's wherever it sorts.
        rememberInThread(sessionId, 'local-retry')
        expect(placeWaitingMessages(waiting, true, sessionId)).toEqual({ inThread: retry, inPanel: [hubRow] })
        // The agent turns free: the row the thread has is still that one, and the other waits its turn.
        expect(placeWaitingMessages(waiting, false, sessionId)).toEqual({ inThread: retry, inPanel: [hubRow] })
    })

    it('does not let an older failure, retried while a new send is on its way, push that send out of the thread', () => {
        const sessionId = 'session-1'
        // Both still on this device, so neither has a sequence number: the older one sorts first.
        const current = row('current', { seq: null, createdAt: 2_000, status: 'sending' })
        const olderRetry = row('older', { seq: null, createdAt: 1_000, status: 'sending' })
        expect(sortQueuedMessages([current, olderRetry]).map((message) => message.id)).toEqual(['older', 'current'])
        // The agent is free: the new send is the thread's row.
        expect(placeWaitingMessages([current], false, sessionId)).toEqual({ inThread: current, inPanel: [] })
        // The older failed message is retried meanwhile: it waits behind the row the thread shows.
        rememberInThread(sessionId, 'local-older')
        expect(placeWaitingMessages([current, olderRetry], false, sessionId)).toEqual({ inThread: current, inPanel: [olderRetry] })
        // That one taken, the retry has the thread, though the agent has started on the other.
        expect(placeWaitingMessages([olderRetry], true, sessionId)).toEqual({ inThread: olderRetry, inPanel: [] })
    })

    it('forgets a row once the agent has taken it: the next one does not inherit its place', () => {
        placeWaitingMessages([first, second], false, sessionId)
        // First is taken; the agent is now working on it, and second waits for that turn to end.
        forgetSettledInThread(sessionId, (key) => keys([first]).has(key))
        expect(placeWaitingMessages([second], true, sessionId)).toEqual({ inThread: null, inPanel: [second] })
    })

    it('keeps a row the window no longer holds, since a refused cancel may put it back', () => {
        placeWaitingMessages([first], false, sessionId)
        // The window does not hold first at all here: nothing says it is settled.
        forgetSettledInThread(sessionId, () => false)
        expect(placeWaitingMessages([first], true, sessionId).inThread).toBe(first)
    })

    it('keeps no more than the last few dozen rows in mind', () => {
        for (let index = 0; index < 40; index += 1) {
            placeWaitingMessages([row(`row-${index}`)], false, sessionId)
        }
        // The oldest have been dropped: drawn while the agent was busy, they are the panel's.
        expect(placeWaitingMessages([row('row-0')], true, sessionId).inThread).toBeNull()
        expect(placeWaitingMessages([row('row-39')], true, sessionId).inThread).not.toBeNull()
    })

    it('while the thread shows an older part of the conversation, nothing waits in it: the row it shows waits in the panel with the others, and has its place back at the end', () => {
        resetWaitingPlacement()
        expect(placeWaitingMessages([first, second], false, sessionId)).toEqual({ inThread: first, inPanel: [second] })
        // A search result opened above messages that are not loaded: the thread is not at its end, and a
        // message waiting for the agent is not the next thing said there.
        expect(placeWaitingMessages([first, second], false, sessionId, false)).toEqual({ inThread: null, inPanel: [first, second] })
        // The row the thread showed is not forgotten for it: back at the end, it is there again, alone.
        expect(placeWaitingMessages([first, second], false, sessionId)).toEqual({ inThread: first, inPanel: [second] })
        // And a thread that never showed one takes none meanwhile, be the agent ever so free.
        expect(placeWaitingMessages([first], false, 'another-session', false)).toEqual({ inThread: null, inPanel: [first] })
        expect(placeWaitingMessages([first], false, 'another-session')).toEqual({ inThread: first, inPanel: [] })
    })
})
