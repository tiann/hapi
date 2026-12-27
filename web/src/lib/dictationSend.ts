import type { ApiClient } from '@/api/client'
import type { MessageDeliveryMode } from '@hapi/protocol'
import { makeClientSideId } from '@/lib/messages'

/**
 * Voice sends bypass `useSendMessage`, so mint the localId it would. Agents
 * echo the user turn back with that id (shared Codex `clientUserMessageId`);
 * without it the hub cannot dedupe the echo and the message shows twice.
 */
export function sendVoiceMessage(
    api: Pick<ApiClient, 'sendMessage'>,
    sessionId: string,
    text: string,
    deliveryMode?: MessageDeliveryMode,
): Promise<void> {
    return api.sendMessage(sessionId, text, makeClientSideId('local'), undefined, undefined, deliveryMode)
}

/**
 * Whether a dictation Send can deliver the transcript directly to the session,
 * which survives navigating away. Otherwise the transcript is inserted into the
 * composer and submitted through the regular send path.
 *
 * `blocksScheduling` must come from the composer's full attachment
 * accounting (visible + hidden persisted + still-hydrating drafts, see
 * HappyComposer's `blocksScheduling`): an inactive composer keeps
 * persisted attachment blobs out of the visible `attachments` array, so
 * checking only visible attachments would expose direct Send for an
 * inactive session whose hidden drafts would then be stranded on the
 * obsolete source session after resume.
 */
export function dictationDirectSendEligible(args: {
    active: boolean
    /** True when a session resolver (inactive-session resume) is available. */
    resolveSessionIdAvailable: boolean
    /** Visible, hidden, or still-hydrating attachment drafts present. */
    blocksScheduling: boolean
    pendingSchedule: unknown
    scratchlistMode: boolean
}): boolean {
    return (args.active || args.resolveSessionIdAvailable)
        && !args.blocksScheduling
        && args.pendingSchedule == null
        && !args.scratchlistMode
}

/**
 * Whether the given pathname is the session detail page for `sessionId`.
 * Used to avoid navigating away from where the operator currently is when
 * a background voice send completes after they left the source session.
 */
/**
 * Whether the source session's chat is what the operator is looking at.
 * `chatBesideFiles` covers the wide layout, where the files/file routes render
 * next to the still-mounted chat; narrow full-pane file views don't count.
 */
export function isOnSessionPage(pathname: string, sessionId: string, options?: { chatBesideFiles?: boolean }): boolean {
    const path = pathname.replace(/\/$/, '')
    const base = `/sessions/${sessionId}`
    if (path === base) return true
    return options?.chatBesideFiles === true && (path === `${base}/files` || path === `${base}/file`)
}

export async function resolveVoiceSession(
    api: Pick<ApiClient, 'getSession' | 'resumeSession'>,
    sessionId: string,
): Promise<{ sessionId: string; resumed: boolean }> {
    const { session } = await api.getSession(sessionId)
    if (session.active) return { sessionId, resumed: false }
    const resolvedSessionId = await api.resumeSession(sessionId, { permissionMode: session.permissionMode ?? undefined })
    return { sessionId: resolvedSessionId, resumed: true }
}
