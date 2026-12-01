import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DecryptedMessage } from '@/types/api'
import {
    PARKED_AFTER_MS,
    getParkedSnapshot,
    isRowParked,
    judgeParked,
    markParkedDue,
    noteStopped,
    parkedDueAt,
    parkedRowKey,
    resetParkedMessages,
    useParked,
    useParkedRows,
} from './parked-messages'

function row(localId: string, overrides: Partial<DecryptedMessage> = {}): DecryptedMessage {
    return {
        id: `server-${localId}`,
        localId,
        createdAt: 1000,
        seq: 1,
        invokedAt: null,
        status: 'queued',
        content: { role: 'user', content: { type: 'text', text: localId } },
        ...overrides,
    } as unknown as DecryptedMessage
}

const parkedOf = (sessionId: string) => getParkedSnapshot(sessionId).rows.map((message) => message.localId)

describe('parked messages', () => {
    const S = 'session-1'

    beforeEach(() => {
        resetParkedMessages()
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    /** Let the time a row has been waiting pass, as the hook's timer would have the hub's clock read again. */
    const waitOut = (ms = PARKED_AFTER_MS) => {
        vi.setSystemTime(Date.now() + ms)
        markParkedDue(S)
    }

    it('a row waits its time with the agent free before it is parked', () => {
        const a = row('a')
        judgeParked(S, [a], false)
        expect(parkedOf(S)).toEqual([])
        expect(parkedDueAt(S)).toBe(1_000_000 + PARKED_AFTER_MS)
        // Not its time yet
        vi.setSystemTime(1_000_000 + PARKED_AFTER_MS - 1)
        markParkedDue(S)
        expect(parkedOf(S)).toEqual([])
        waitOut()
        expect(parkedOf(S)).toEqual(['a'])
        expect(isRowParked(S, a)).toBe(true)
        expect(parkedDueAt(S)).toBeNull()
    })

    it('each row from when it was first seen there', () => {
        const a = row('a')
        const b = row('b')
        judgeParked(S, [a], false)
        vi.setSystemTime(Date.now() + 1_000)
        judgeParked(S, [a, b], false)
        vi.setSystemTime(Date.now() + 500)
        markParkedDue(S)
        expect(parkedOf(S)).toEqual(['a'])
        waitOut()
        expect(parkedOf(S)).toEqual(['a', 'b'])
    })

    it('nothing is parked while the agent works, and the wait starts over when it is free again', () => {
        const a = row('a')
        judgeParked(S, [a], true)
        expect(parkedOf(S)).toEqual([])
        expect(parkedDueAt(S)).toBeNull()

        judgeParked(S, [a], false)
        waitOut(PARKED_AFTER_MS - 100)
        // The agent is off again before the row's time is up
        judgeParked(S, [a, row('b')], true)
        expect(parkedOf(S)).toEqual([])
        judgeParked(S, [a, row('b')], false)
        waitOut(PARKED_AFTER_MS - 100)
        expect(parkedOf(S)).toEqual([])
        waitOut(100)
        expect(parkedOf(S)).toEqual(['a', 'b'])
    })

    it('after a stop a row is parked at once, with no wait', () => {
        const a = row('a')
        judgeParked(S, [a], false)
        noteStopped(S, true)
        expect(parkedOf(S)).toEqual(['a'])
        expect(parkedDueAt(S)).toBeNull()
        // A row that turns up afterwards is no more on its way than the first
        judgeParked(S, [a, row('b')], false)
        expect(parkedOf(S)).toEqual(['a', 'b'])
    })

    it('what the stop left behind is parked only for as long as the agent is free', () => {
        const a = row('a')
        noteStopped(S, true)
        judgeParked(S, [a], false)
        expect(parkedOf(S)).toEqual(['a'])
        // The user says "send", and the agent works again: the stop is history (the stop's own
        // notice is over), and the next row that waits is on its way.
        judgeParked(S, [row('b')], true)
        expect(parkedOf(S)).toEqual([])
        noteStopped(S, false)
        judgeParked(S, [row('b')], false)
        expect(parkedOf(S)).toEqual([])
        waitOut()
        expect(parkedOf(S)).toEqual(['b'])
    })

    it('a row no longer waiting is forgotten, and so is one put back later', () => {
        const a = row('a')
        judgeParked(S, [a], false)
        waitOut()
        expect(parkedOf(S)).toEqual(['a'])
        judgeParked(S, [], false)
        expect(parkedOf(S)).toEqual([])
        // Cancelled and put back by a refused cancel: it waits its time from the start
        judgeParked(S, [a], false)
        expect(parkedOf(S)).toEqual([])
        waitOut()
        expect(parkedOf(S)).toEqual(['a'])
    })

    it('a row still on the wire, a failed one, and one whose delivery is not made out are never parked', () => {
        const onTheWire = row('wire', { status: 'sending', id: 'wire' })
        const failed = row('failed', { status: 'failed' })
        const unknown = row('unknown', { deliveryState: 'indeterminate' })
        const confirming = row('confirming', { deliveryPending: true })
        const plain = row('plain')
        judgeParked(S, [onTheWire, failed, unknown, confirming, plain], false)
        waitOut()
        expect(parkedOf(S)).toEqual(['plain'])
        for (const message of [onTheWire, failed, unknown, confirming]) {
            expect(isRowParked(S, message)).toBe(false)
        }
    })

    it('what the hub holds is parked whatever its status: a message sent to an agent that was free stays "sending" until taken', () => {
        // Sent while the agent was free: the hub echoed it, and its status only changes when it is taken.
        const stillSending = row('free', { status: 'sending' })
        // Read from the hub: no status at all.
        const read = row('read', { status: undefined })
        judgeParked(S, [stillSending, read], false)
        waitOut()
        expect(parkedOf(S)).toEqual(['free', 'read'])
    })

    it('two sessions are judged apart', () => {
        const a = row('a')
        noteStopped(S, true)
        judgeParked(S, [a], false)
        judgeParked('session-2', [a], false)
        expect(parkedOf(S)).toEqual(['a'])
        expect(parkedOf('session-2')).toEqual([])
        expect(isRowParked('session-2', a)).toBe(false)
    })

    it('what reads the parked rows reads them again when they change', () => {
        const a = row('a')
        const { result } = renderHook(() => useParked(S))
        expect(result.current.rows).toEqual([])
        act(() => {
            judgeParked(S, [a], false)
        })
        expect(result.current.rows).toEqual([])
        act(() => {
            noteStopped(S, true)
        })
        expect(result.current.rows).toEqual([a])
        expect(result.current.stopped).toBe(true)
        act(() => {
            noteStopped(S, false)
        })
        expect(result.current.rows).toEqual([])
        expect(result.current.stopped).toBe(false)
    })

    it('a row is known by the id the hub gave it, or by its own while the hub has not echoed it', () => {
        expect(parkedRowKey(row('a'))).toBe('a')
        expect(parkedRowKey(row('b', { localId: null }))).toBe('server-b')
        expect(parkedRowKey(row('c', { localId: undefined }))).toBe('server-c')
    })

    describe('useParkedRows', () => {
        it('judges the rows it is given against the agent, and a row is parked once its time is up', async () => {
            const a = row('a')
            const rows = [a]
            const { result } = renderHook(() => useParkedRows(S, rows, false))
            expect(result.current.rows).toEqual([])
            // The hook's own timer: PARKED_AFTER_MS on, the row is read again as parked.
            await act(async () => {
                vi.setSystemTime(Date.now() + PARKED_AFTER_MS)
                vi.advanceTimersByTime(PARKED_AFTER_MS)
            })
            expect(result.current.rows).toEqual([a])
        })

        it('says at once what a stop left, and nothing while the agent works', () => {
            const a = row('a')
            noteStopped(S, true)
            const rows = [a]
            const { result, rerender } = renderHook(({ busy }) => useParkedRows(S, rows, busy), { initialProps: { busy: false } })
            expect(result.current.rows).toEqual([a])
            rerender({ busy: true })
            expect(result.current.rows).toEqual([])
        })
    })
})
