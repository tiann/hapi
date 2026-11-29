import { beforeEach, describe, expect, it } from 'vitest'
import type { SendMessageInput } from '@/hooks/mutations/useSendMessage'
import {
    SEND_OUTBOX_CAPACITY,
    forgetSend,
    listSends,
    markSendAttempted,
    markSendFailed,
    outboxIsFull,
    reloadSendOutboxForTests,
    rememberSend,
    resetSendOutbox,
} from './sendOutbox'

const input = (localId: string, sessionId = 'session-1'): SendMessageInput => ({
    sessionId, text: `text of ${localId}`, localId, createdAt: 1_000,
    attachments: [{ id: 'a1', filename: 'notes.txt', mimeType: 'text/plain', size: 7, path: '/tmp/notes.txt' }],
    scheduledAt: null, deliveryMode: 'queue', live: true, draftWrites: [],
})

describe('send outbox', () => {
    beforeEach(() => {
        resetSendOutbox()
    })

    it('keeps a send from the moment it leaves the composer until its fate leaves this page', () => {
        rememberSend(input('local-a'))
        rememberSend(input('local-b'))
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['local-a', 'local-b'])
        expect(listSends('session-1')[0]).toEqual({ input: input('local-a'), failed: null })
        // Said again (a retry, or a page that found it after a reload): still one entry.
        rememberSend(input('local-a'))
        expect(listSends('session-1')).toHaveLength(2)
        forgetSend('session-1', 'local-a')
        expect(listSends('session-1').map((send) => send.input.localId)).toEqual(['local-b'])
        // Nothing of it left: forgetting again changes nothing.
        forgetSend('session-1', 'local-a')
        expect(listSends('session-1')).toHaveLength(1)
    })

    it('marks a failed send with its reason, and only a send it has', () => {
        rememberSend(input('local-a'))
        markSendFailed('session-1', 'local-a', 'HTTP 502 Bad Gateway')
        expect(listSends('session-1')[0]?.failed).toBe('HTTP 502 Bad Gateway')
        markSendFailed('session-1', 'local-x', 'nothing to mark')
        expect(listSends('session-1')).toHaveLength(1)
    })

    it('keeps every send: full, it says so, and the oldest is not let go to make room', () => {
        expect(outboxIsFull()).toBe(false)
        for (let at = 0; at < SEND_OUTBOX_CAPACITY; at++) rememberSend(input(`local-${at}`))
        expect(outboxIsFull()).toBe(true)
        // One more is not this store's to refuse (the sender is asked first); but nor is it carried by dropping the oldest.
        rememberSend(input('one-more'))
        expect(listSends('session-1')).toHaveLength(SEND_OUTBOX_CAPACITY + 1)
        expect(listSends('session-1')[0]?.input.localId).toBe('local-0')
        forgetSend('session-1', 'local-0')
        expect(outboxIsFull()).toBe(true)
        forgetSend('session-1', 'local-1')
        expect(outboxIsFull()).toBe(false)
    })

    it('notes when a send\'s request left the page, and keeps that across a reload', () => {
        rememberSend(input('local-a'))
        expect(listSends('session-1')[0]?.attemptedAt).toBeUndefined()
        const now = Date.now()
        markSendAttempted('session-1', 'local-a')
        const attemptedAt = listSends('session-1')[0]?.attemptedAt
        // Noted at the time of the call: the same moment, to within what a loaded machine may take.
        expect(Math.abs(attemptedAt! - now)).toBeLessThan(1_000)
        reloadSendOutboxForTests()
        expect(listSends('session-1')[0]?.attemptedAt).toBe(attemptedAt)
        // A send it does not have is nothing to note.
        markSendAttempted('session-1', 'local-x')
        expect(listSends('session-1')).toHaveLength(1)
    })

    it('is per session, and survives a reload', () => {
        rememberSend(input('local-a', 'session-1'))
        rememberSend(input('local-a', 'session-2'))
        reloadSendOutboxForTests()
        expect(listSends('session-1').map((send) => send.input.text)).toEqual(['text of local-a'])
        expect(listSends('session-2').map((send) => send.input.text)).toEqual(['text of local-a'])
        expect(listSends('session-3')).toEqual([])
    })

    it('survives storage that holds something else', () => {
        sessionStorage.setItem('hapi:send-outbox:v1', '{"not":"an array"}')
        reloadSendOutboxForTests()
        expect(listSends('session-1')).toEqual([])
        rememberSend(input('local-a'))
        expect(listSends('session-1')).toHaveLength(1)
    })
})
