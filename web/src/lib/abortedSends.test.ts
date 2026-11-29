import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    ABORTED_SEND_MAX_AGE_MS,
    forgetSendAborted,
    getAbortedSendsVersion,
    isSendAborted,
    listAbortedSends,
    listUnsettledAbortedSends,
    markSendAborted,
    noteAbortedSendWord,
    reloadAbortedSendsForTests,
    resetAbortedSends,
    subscribeAbortedSends,
} from './abortedSends'

describe('aborted sends', () => {
    beforeEach(() => {
        resetAbortedSends()
    })
    afterEach(() => {
        resetAbortedSends()
        vi.useRealTimers()
    })

    it('remembers a send cancelled in flight, for its session', () => {
        markSendAborted('session-1', 'local-a')
        expect(isSendAborted('session-1', 'local-a')).toBe(true)
        // The same local id in another session is another message.
        expect(isSendAborted('session-2', 'local-a')).toBe(false)
        expect(isSendAborted('session-1', 'local-b')).toBe(false)
        expect(isSendAborted('session-1', null)).toBe(false)
        expect(listAbortedSends('session-1').map((entry) => entry.localId)).toEqual(['local-a'])
        expect(listAbortedSends('session-2')).toEqual([])
    })

    it('lists every send still awaiting its fate, whatever its session, and tells nobody', () => {
        vi.useFakeTimers()
        const told = vi.fn()
        subscribeAbortedSends(told)
        markSendAborted('session-1', 'local-a')
        markSendAborted('session-2', 'local-b')
        forgetSendAborted('session-1', 'local-a')
        told.mockClear()
        const versionBefore = getAbortedSendsVersion()
        expect(listUnsettledAbortedSends().map((entry) => [entry.sessionId, entry.localId])).toEqual([['session-2', 'local-b']])
        // Too old to matter is left out, as everywhere — and nothing is dropped or told on the way:
        // this runs as the page is going away, with no time to spare.
        vi.setSystemTime(Date.now() + ABORTED_SEND_MAX_AGE_MS + 1)
        expect(listUnsettledAbortedSends()).toEqual([])
        expect(getAbortedSendsVersion()).toBe(versionBefore)
        expect(told).not.toHaveBeenCalled()
    })

    it('stops hiding a send once its fate is settled', () => {
        markSendAborted('session-1', 'local-a')
        forgetSendAborted('session-1', 'local-a')
        expect(isSendAborted('session-1', 'local-a')).toBe(false)
        expect(listAbortedSends('session-1')).toEqual([])
    })

    it('remembers that a message was sent before, and keeps that when it is said again', () => {
        markSendAborted('session-1', 'local-a', { again: true })
        expect(listAbortedSends('session-1')[0]).toMatchObject({ localId: 'local-a', again: true })
        markSendAborted('session-1', 'local-a')
        expect(listAbortedSends('session-1')[0]).toMatchObject({ localId: 'local-a', again: true })
        markSendAborted('session-1', 'local-b')
        expect(listAbortedSends('session-1').map((entry) => entry.localId)).toEqual(['local-a', 'local-b'])
        expect(listAbortedSends('session-1')[1]).not.toHaveProperty('again')
    })

    it('keeps with an entry what the user was told of it, without telling the views', () => {
        markSendAborted('session-1', 'local-a', { again: true })
        noteAbortedSendWord('session-1', 'local-a', 'cancelled')
        expect(listAbortedSends('session-1')[0]).toMatchObject({ again: true, word: 'cancelled' })
        // Nothing a view reads changed: a listener is not woken, let alone led to settle the entry.
        const told = vi.fn()
        const unsubscribe = subscribeAbortedSends(told)
        noteAbortedSendWord('session-1', 'local-a', 'cancelled')
        noteAbortedSendWord('session-1', 'local-a', 'taken')
        noteAbortedSendWord('session-1', 'local-none', 'taken')
        expect(told).not.toHaveBeenCalled()
        unsubscribe()
        expect(listAbortedSends('session-1')[0]).toMatchObject({ word: 'taken' })
    })

    it('outlives a page reload', () => {
        markSendAborted('session-1', 'local-a')
        reloadAbortedSendsForTests()
        expect(isSendAborted('session-1', 'local-a')).toBe(true)
        expect(listAbortedSends('session-1')).toHaveLength(1)
    })

    it('survives storage that holds something else', () => {
        localStorage.setItem('hapi:aborted-sends:v1', '{"not":"an array"}')
        reloadAbortedSendsForTests()
        expect(isSendAborted('session-1', 'local-a')).toBe(false)
        markSendAborted('session-1', 'local-a')
        expect(isSendAborted('session-1', 'local-a')).toBe(true)
    })

    it('forgets what nothing resolved after ten minutes', () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        markSendAborted('session-1', 'local-old')
        vi.setSystemTime(1_000_000 + ABORTED_SEND_MAX_AGE_MS - 1)
        expect(isSendAborted('session-1', 'local-old')).toBe(true)
        vi.setSystemTime(1_000_000 + ABORTED_SEND_MAX_AGE_MS + 1)
        expect(isSendAborted('session-1', 'local-old')).toBe(false)
        expect(listAbortedSends('session-1')).toEqual([])
    })

    it('writes the ledger before it tells the views, so a listener that reads it sees the change', () => {
        // The reconciler is such a listener: told that an entry is gone, it reads the ledger at once.
        const seen: boolean[] = []
        subscribeAbortedSends(() => { seen.push(isSendAborted('session-1', 'local-a')) })
        markSendAborted('session-1', 'local-a')
        forgetSendAborted('session-1', 'local-a')
        expect(seen).toEqual([true, false])
    })

    it('drops an expired entry before it tells the views, so a listener that lists them is not led round in a circle', () => {
        vi.useFakeTimers()
        vi.setSystemTime(1_000_000)
        markSendAborted('session-1', 'local-old')
        const listener = vi.fn(() => { listAbortedSends('session-1') })
        subscribeAbortedSends(listener)
        vi.setSystemTime(1_000_000 + ABORTED_SEND_MAX_AGE_MS + 1)
        expect(listAbortedSends('session-1')).toEqual([])
        expect(listener).toHaveBeenCalledTimes(1)
    })

    it('tells the views when a row starts or stops being hidden', () => {
        const listener = vi.fn()
        const unsubscribe = subscribeAbortedSends(listener)
        const version = getAbortedSendsVersion()

        markSendAborted('session-1', 'local-a')
        expect(listener).toHaveBeenCalledTimes(1)
        expect(getAbortedSendsVersion()).toBe(version + 1)

        // Said again: the same rows stay hidden, so there is nothing to render again.
        markSendAborted('session-1', 'local-a')
        expect(listener).toHaveBeenCalledTimes(1)
        // Nor when there was nothing to forget.
        forgetSendAborted('session-1', 'local-b')
        expect(listener).toHaveBeenCalledTimes(1)

        forgetSendAborted('session-1', 'local-a')
        expect(listener).toHaveBeenCalledTimes(2)
        expect(getAbortedSendsVersion()).toBe(version + 2)

        unsubscribe()
        markSendAborted('session-1', 'local-c')
        expect(listener).toHaveBeenCalledTimes(2)
    })
})
