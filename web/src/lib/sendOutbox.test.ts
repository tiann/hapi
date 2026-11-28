import { beforeEach, describe, expect, it } from 'vitest'
import type { SendMessageInput } from '@/hooks/mutations/useSendMessage'
import {
    forgetSend,
    listSends,
    markSendFailed,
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
