import { clearDraft, getDraftWriteRevision } from '@/lib/composer-drafts'
import { clearDraftAttachments, getAttachmentDraftWriteRevision } from '@/lib/composer-attachment-drafts'

/**
 * What the two draft stores of a session had written when a send left the composer; `null` when
 * that is not known — for a send replayed after a reload, the counts having started over — in
 * which case nothing of the session's draft is cleared on its success.
 */
export type DraftWrites = { sessionId: string; text: number | null; attachments: number | null }

/** Reads it for the sessions a send touches: where it is going, and the session the composer is on. */
export function readDraftWrites(...sessionIds: (string | null | undefined)[]): DraftWrites[] {
    const writes: DraftWrites[] = []
    for (const sessionId of sessionIds) {
        if (!sessionId || writes.some((entry) => entry.sessionId === sessionId)) continue
        writes.push({
            sessionId,
            text: getDraftWriteRevision(sessionId),
            attachments: getAttachmentDraftWriteRevision(sessionId),
        })
    }
    return writes
}

/**
 * Clear draft(s) after a successful send: what was stored while the message was being typed is
 * the message now, and must not come back as a draft.
 *
 * When `resolveSessionId` swaps the session (e.g. inactive → resumed),
 * the sent ID differs from the route's session ID, so both must be cleared.
 *
 * `sent` is what the stores had written when this send left the composer (`readDraftWrites`, taken
 * by useSendMessage when it dispatches). A draft stored after that is newer than the message: the
 * composer stays free while the request is out, so a follow-up typed meanwhile is stored when the
 * user leaves the page, before the request's answer comes back. That one stays.
 */
export function clearDraftsAfterSend(
    sentSessionId: string,
    routeSessionId: string | null,
    sent?: readonly DraftWrites[],
): void {
    for (const sessionId of new Set([sentSessionId, routeSessionId])) {
        if (!sessionId) continue
        const atSend = sent?.find((entry) => entry.sessionId === sessionId)
        // A chat the send did not go through is not its place to clear: a page reused for another
        // chat while a request is out names that chat as the route's session when the answer comes.
        if (sent && !atSend) continue
        // What was stored since this send left the composer is newer than the message and stays.
        if (!atSend || (atSend.text !== null && atSend.text === getDraftWriteRevision(sessionId))) clearDraft(sessionId)
        if (!atSend || (atSend.attachments !== null && atSend.attachments === getAttachmentDraftWriteRevision(sessionId))) {
            clearDraftAttachments(sessionId)
        }
    }
}
