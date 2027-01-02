import { createHmac } from 'node:crypto'
import { encodePasskeyUserHandle, PASSKEY_ACCOUNT_TAG_BYTES } from '@hapi/protocol/passkey'
import { SignJWT, jwtVerify } from 'jose'
import { z } from 'zod'

const WEB_JWT_TTL = '4h'
export const PASSKEY_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60
const PASSKEY_SESSION_TYPE = 'passkey_session'

/** Short-lived bearer token accepted by the web API, SSE, and `/terminal`. */
export async function signWebJwt(jwtSecret: Uint8Array, userId: number, namespace: string): Promise<string> {
    return await new SignJWT({ uid: userId, ns: namespace })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime(WEB_JWT_TTL)
        .sign(jwtSecret)
}

/**
 * Long-lived refresh credential handed out after a passkey assertion. It has
 * no `uid` claim, so the web/terminal auth middleware never accepts it as a
 * bearer token; it can only be exchanged at `POST /api/auth`, which re-checks
 * that the backing passkey still exists and is still valid.
 */
export async function signPasskeySession(
    jwtSecret: Uint8Array,
    credentialId: string,
    namespace: string
): Promise<string> {
    return await new SignJWT({ typ: PASSKEY_SESSION_TYPE, cid: credentialId, ns: namespace })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime(`${PASSKEY_SESSION_TTL_SECONDS}s`)
        .sign(jwtSecret)
}

const passkeySessionSchema = z.object({
    typ: z.literal(PASSKEY_SESSION_TYPE),
    cid: z.string().min(1),
    ns: z.string()
})

export async function verifyPasskeySession(
    jwtSecret: Uint8Array,
    token: string
): Promise<{ credentialId: string; namespace: string } | null> {
    try {
        const verified = await jwtVerify(token, jwtSecret, { algorithms: ['HS256'] })
        const parsed = passkeySessionSchema.safeParse(verified.payload)
        if (!parsed.success) return null
        return { credentialId: parsed.data.cid, namespace: parsed.data.ns }
    } catch {
        return null
    }
}

export const MEDIA_TOKEN_TTL_SECONDS = 4 * 60 * 60

export type MediaTokenClaims = { sessionId: string; namespace: string; path: string; version?: string }

/** Media URLs get their own key, so nothing that checks web tokens can accept one, and vice versa. */
function mediaTokenKey(jwtSecret: Uint8Array): Uint8Array {
    return createHmac('sha256', jwtSecret).update('hapi-media-token').digest()
}

/** Lets a media element read one file of one session. */
export async function signMediaToken(jwtSecret: Uint8Array, claims: MediaTokenClaims): Promise<string> {
    return await new SignJWT({ sid: claims.sessionId, ns: claims.namespace, path: claims.path, ver: claims.version })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime(`${MEDIA_TOKEN_TTL_SECONDS}s`)
        .sign(mediaTokenKey(jwtSecret))
}

const mediaTokenSchema = z.object({
    sid: z.string().min(1),
    ns: z.string(),
    path: z.string().min(1),
    ver: z.string().optional()
})

export async function verifyMediaToken(jwtSecret: Uint8Array, token: string): Promise<MediaTokenClaims | null> {
    try {
        const verified = await jwtVerify(token, mediaTokenKey(jwtSecret), { algorithms: ['HS256'] })
        const parsed = mediaTokenSchema.safeParse(verified.payload)
        if (!parsed.success) return null
        return { sessionId: parsed.data.sid, namespace: parsed.data.ns, path: parsed.data.path, version: parsed.data.ver }
    } catch {
        return null
    }
}

/**
 * Keyed fingerprint of the CLI access token. Passkeys record the fingerprint
 * current at registration; rotating `CLI_API_TOKEN` changes it and thereby
 * revokes every passkey (and passkey session) registered under the old token.
 */
export function cliTokenFingerprint(jwtSecret: Uint8Array, cliApiToken: string): string {
    return createHmac('sha256', jwtSecret)
        .update(`hapi-passkey-token:${cliApiToken}`)
        .digest('base64url')
}

/** Stable, hub-specific WebAuthn user handle for a namespace. */
export async function passkeyUserHandle(jwtSecret: Uint8Array, namespace: string, hub: string): Promise<Uint8Array<ArrayBuffer>> {
    const digest = createHmac('sha256', jwtSecret)
        .update(`hapi-passkey-user:${namespace}`)
        .digest()
    return encodePasskeyUserHandle(hub, digest.subarray(0, PASSKEY_ACCOUNT_TAG_BYTES))
}
