import { decodeJwtIdentityKey } from '@/lib/authIdentity'

/**
 * Composer drafts are durable browser state, so they are partitioned by the
 * hub and the authenticated identity that wrote them. A tab switching between
 * two Access accounts in one namespace must not restore the other account's
 * unsent text or attachments for the same session id.
 *
 * The scope is advanced only when a composer for the new identity mounts.
 * The outgoing composer's cleanup therefore still saves under the identity it
 * belongs to before the scope moves on.
 */
let currentScope = ''

export function getComposerDraftScope(): string {
    return currentScope
}

export function setComposerDraftScope(scope: string): void {
    currentScope = scope
}

/** Hub origin plus the JWT's authenticated identity, excluding the token's expiry/refresh. */
export function composerDraftIdentityScope(baseUrl: string, token: string | null | undefined): string {
    if (!token) return ''
    return `${baseUrl}\u0000${decodeJwtIdentityKey(token) ?? ''}`
}

export function scopedDraftKey(sessionId: string, scope = currentScope): string {
    return scope ? `${scope}\u0000${sessionId}` : sessionId
}
