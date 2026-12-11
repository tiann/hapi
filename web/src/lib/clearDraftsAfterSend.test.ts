import { describe, it, expect, vi, beforeEach } from 'vitest'

const stores = vi.hoisted(() => ({ text: new Map<string, number>(), attachments: new Map<string, number>() }))

vi.mock('@/lib/composer-drafts', () => ({
    clearDraft: vi.fn(),
    getDraftWriteRevision: (sessionId: string) => stores.text.get(sessionId) ?? 0,
}))
vi.mock('@/lib/composer-attachment-drafts', () => ({
    clearDraftAttachments: vi.fn(),
    getAttachmentDraftWriteRevision: (sessionId: string) => stores.attachments.get(sessionId) ?? 0,
}))

import { clearDraft } from '@/lib/composer-drafts'
import { clearDraftAttachments } from '@/lib/composer-attachment-drafts'
import { clearDraftsAfterSend, readDraftWrites, type DraftWrites } from './clearDraftsAfterSend'

const mockClearDraft = vi.mocked(clearDraft)
const mockClearDraftAttachments = vi.mocked(clearDraftAttachments)

describe('clearDraftsAfterSend', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        stores.text.clear()
        stores.attachments.clear()
    })

    it('clears the sent session draft', () => {
        clearDraftsAfterSend('session-A', 'session-A')
        expect(mockClearDraft).toHaveBeenCalledWith('session-A')
        expect(mockClearDraft).toHaveBeenCalledTimes(1)
        expect(mockClearDraftAttachments).toHaveBeenCalledWith('session-A')
    })

    it('clears both drafts when session was resolved to a different ID', () => {
        clearDraftsAfterSend('resolved-B', 'session-A')
        expect(mockClearDraft).toHaveBeenCalledWith('resolved-B')
        expect(mockClearDraft).toHaveBeenCalledWith('session-A')
        expect(mockClearDraft).toHaveBeenCalledTimes(2)
        expect(mockClearDraftAttachments).toHaveBeenCalledWith('resolved-B')
        expect(mockClearDraftAttachments).toHaveBeenCalledWith('session-A')
        expect(mockClearDraftAttachments).toHaveBeenCalledTimes(2)
    })

    it('only clears sent session when route session is null', () => {
        clearDraftsAfterSend('session-A', null)
        expect(mockClearDraft).toHaveBeenCalledWith('session-A')
        expect(mockClearDraft).toHaveBeenCalledTimes(1)
        expect(mockClearDraftAttachments).toHaveBeenCalledWith('session-A')
    })

    it('clears what was stored before the send left the composer', () => {
        stores.text.set('session-A', 3)
        stores.attachments.set('session-A', 1)
        const sent = readDraftWrites('session-A')
        clearDraftsAfterSend('session-A', 'session-A', sent)
        expect(mockClearDraft).toHaveBeenCalledTimes(1)
        expect(mockClearDraftAttachments).toHaveBeenCalledTimes(1)
    })

    it('clears nothing for a send replayed after a reload, whose record of the stores is not this page\'s', () => {
        stores.text.set('session-A', 0)
        stores.attachments.set('session-A', 0)
        // The counts started over with the reload, so "nothing written" would match by accident; a
        // draft stored before the reload is not the message's, and stays.
        clearDraftsAfterSend('session-A', 'session-A', [{ sessionId: 'session-A', text: null, attachments: null }])
        expect(mockClearDraft).not.toHaveBeenCalled()
        expect(mockClearDraftAttachments).not.toHaveBeenCalled()
    })

    it('clears nothing of a chat the send did not go through', () => {
        stores.text.set('session-A', 3)
        stores.text.set('session-B', 3)
        // The page that sent to session-A was reused for session-B before the answer came back.
        clearDraftsAfterSend('session-A', 'session-B', [{ sessionId: 'session-A', text: 3, attachments: 0 }])
        expect(mockClearDraft).toHaveBeenCalledTimes(1)
        expect(mockClearDraft).toHaveBeenCalledWith('session-A')
        expect(mockClearDraftAttachments).toHaveBeenCalledTimes(1)
        expect(mockClearDraftAttachments).toHaveBeenCalledWith('session-A')
    })

    it('keeps a draft stored after the send left the composer', () => {
        // The message was stored as a draft while it was typed; the send leaves with that on record.
        stores.text.set('session-A', 3)
        stores.attachments.set('session-A', 1)
        const sent = readDraftWrites('session-A')
        // A follow-up is typed while the request is out and stored when the page is left.
        stores.text.set('session-A', 4)
        stores.attachments.set('session-A', 2)
        clearDraftsAfterSend('session-A', 'session-A', sent)
        expect(mockClearDraft).not.toHaveBeenCalled()
        expect(mockClearDraftAttachments).not.toHaveBeenCalled()
    })

    it('looks at each store on its own', () => {
        const sent: DraftWrites[] = [{ sessionId: 'session-A', text: 3, attachments: 1 }]
        // Only the text was stored again: its draft stays, the attachments are still the message's.
        stores.text.set('session-A', 4)
        stores.attachments.set('session-A', 1)
        clearDraftsAfterSend('session-A', 'session-A', sent)
        expect(mockClearDraft).not.toHaveBeenCalled()
        expect(mockClearDraftAttachments).toHaveBeenCalledWith('session-A')
    })

    it('of a resumed session, clears the route session only when nothing of it was stored since', () => {
        stores.text.set('session-A', 2)
        stores.text.set('resolved-B', 5)
        const sent = readDraftWrites('resolved-B', 'session-A')
        // The user went back to the old session and typed there.
        stores.text.set('session-A', 3)
        clearDraftsAfterSend('resolved-B', 'session-A', sent)
        expect(mockClearDraft).toHaveBeenCalledTimes(1)
        expect(mockClearDraft).toHaveBeenCalledWith('resolved-B')
    })
})
