import { clearDraft } from '@/lib/composer-drafts'
import { clearDraftAttachments } from '@/lib/composer-attachment-drafts'

function clearComposerDraft(sessionId: string, scope?: string): void {
    clearDraft(sessionId, scope)
    clearDraftAttachments(sessionId, scope)
}

/**
 * Clear draft(s) after a successful send.
 * When `resolveSessionId` swaps the session (e.g. inactive → resumed),
 * the sent ID differs from the route's session ID, so both must be cleared.
 * `scope` is the draft scope of the account that started the send; it
 * defaults to the ambient scope.
 */
export function clearDraftsAfterSend(
    sentSessionId: string,
    routeSessionId: string | null,
    scope?: string,
): void {
    clearComposerDraft(sentSessionId, scope)
    if (routeSessionId && sentSessionId !== routeSessionId) {
        clearComposerDraft(routeSessionId, scope)
    }
}
