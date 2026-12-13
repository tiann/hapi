import { decodeJwtPayload } from './authIdentity'

/**
 * Push audience identity.
 *
 * A push registration created under a Cloudflare Access session is bound to
 * that session's subject and namespace. The hub tags such payloads with the
 * audience they were enrolled for, and the service worker compares the tag
 * against the identity the app currently holds: a mismatch means the
 * notification belongs to a different Access account (or none), so its
 * content must stay hidden behind a generic notification.
 */
export type PushAudience = { ns: string; sub: string }

/** Message the app posts to the service worker when its active identity is set or changes. */
export const PUSH_AUDIENCE_MESSAGE_TYPE = 'push-audience'

/**
 * Audience of the current HAPI token: the Cloudflare Access subject and
 * namespace it was issued for. Null when signed out or when the token is not
 * a Cloudflare Access token — those registrations carry no audience tag and
 * keep the untagged notification behavior.
 */
export function pushAudienceFromToken(token: string | null | undefined): PushAudience | null {
    if (!token) return null
    const payload = decodeJwtPayload(token)
    if (!payload || payload.authMethod !== 'cloudflareAccess') return null
    const ns = typeof payload.ns === 'string' ? payload.ns : ''
    const sub = typeof payload.cfAccessSub === 'string' ? payload.cfAccessSub : ''
    if (!ns || !sub) return null
    return { ns, sub }
}

/**
 * Tell the active service worker which identity the app holds. The message
 * goes to the controlling worker; without a controller (it may still be
 * installing) or when the controller refuses the message, it falls back to
 * the ready registration's active worker. If neither can receive it, the
 * worker keeps whatever audience it last stored, and a tagged notification
 * shows full content only while that stored identity matches the payload's
 * tag.
 */
export type PostPushAudienceOptions = {
    revision?: number
    shouldPost?: () => boolean
}

export function postPushAudience(audience: PushAudience | null, options?: PostPushAudienceOptions): void {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
    const message = options?.revision !== undefined
        ? { type: PUSH_AUDIENCE_MESSAGE_TYPE, audience, revision: options.revision }
        : { type: PUSH_AUDIENCE_MESSAGE_TYPE, audience }
    try {
        const controller = navigator.serviceWorker.controller
        if (controller) {
            controller.postMessage(message)
            return
        }
    } catch {
        // The controlling worker refused the message; the ready
        // registration's active worker may still receive it.
    }
    void navigator.serviceWorker.ready
        .then((registration) => {
            if (options?.shouldPost && !options.shouldPost()) return
            registration.active?.postMessage(message)
        })
        .catch(() => {})
}
