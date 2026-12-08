import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
    existsSync,
    linkSync,
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { resolveHapiHomeDir } from '@/configuration'

export const DISPLAY_LINKS_TOKEN_HEADER = 'x-hapi-display-links-token'

/** Private MCP tool arg injected by the HAPI stdio bridge - never agent-authored. */
export const DISPLAY_LINKS_MCP_AUTH_ARG = 'hapiAuthToken'

export function displayLinksTokenPath(sessionId: string, homeDir = resolveHapiHomeDir()): string {
    if (!sessionId) {
        throw new Error('display-links token requires a session id')
    }
    return join(homeDir, 'sessions', sessionId, 'display-links.token')
}

/**
 * Session-scoped secret for POST /display-links. Stored under happy home with
 * mode 0600 - never published in hub metadata or launch argv.
 *
 * `wx` / exclusive link makes this first-writer-wins so the listener's cached
 * token always matches disk; last-wins is unsafe because the source caches.
 *
 * Publish writes the complete credential to a private temp, then `linkSync`
 * into the final path so readers never observe an empty or partial file.
 * Cross-device filesystems that reject hard links fall back to exclusive `wx`
 * of the complete buffer (same first-writer-wins; brief open→write window only
 * on that fallback).
 *
 * Empty-file recovery: no current same-filesystem writer can produce an empty
 * credential — the final path appears only via link of a complete temp (or
 * exclusive wx of complete bytes). An existing empty file is therefore legacy
 * (older versions or a crashed direct-write). On `EEXIST` with an empty
 * re-read, recovery mints via temp + rename-over; concurrent recoverers can
 * still race, but the window is vanishingly rare and the worst case is a
 * cached-token 401 (already retried on the paint path).
 */

function readPublishedDisplayLinksToken(path: string): string | null {
    if (!existsSync(path)) return null
    const existing = readFileSync(path, 'utf8').trim()
    return existing || null
}

/**
 * First-writer-wins publish: complete bytes in temp, then exclusive link (or
 * wx fallback). Returns whether this caller created the final path.
 */
function tryPublishExclusiveDisplayLinksToken(path: string, token: string): 'created' | 'exists' {
    const content = `${token}\n`
    const tmp = join(
        dirname(path),
        `.display-links-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    )
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
    try {
        try {
            linkSync(tmp, path)
            return 'created'
        } catch (error) {
            const code = error && typeof error === 'object' && 'code' in error
                ? (error as NodeJS.ErrnoException).code
                : undefined
            if (code === 'EEXIST') return 'exists'
            // No hard links (EXDEV/EPERM/ENOTSUP) — exclusive create of complete bytes.
            if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'EINVAL') {
                try {
                    writeFileSync(path, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
                    return 'created'
                } catch (wxError) {
                    const wxCode = wxError && typeof wxError === 'object' && 'code' in wxError
                        ? (wxError as NodeJS.ErrnoException).code
                        : undefined
                    if (wxCode === 'EEXIST') return 'exists'
                    throw wxError
                }
            }
            throw error
        }
    } finally {
        try {
            unlinkSync(tmp)
        } catch {
            // Best-effort temp cleanup.
        }
    }
}

/**
 * Legacy empty-file recovery only — see module comment. Mint privately, then
 * rename over the empty path so the final name never holds a partial write.
 */
function replaceEmptyDisplayLinksTokenFile(path: string, token: string): string {
    const tmp = join(
        dirname(path),
        `.display-links-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    )
    writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
        renameSync(tmp, path)
    } catch (error) {
        try {
            unlinkSync(tmp)
        } catch {
            // Best-effort cleanup if rename failed.
        }
        throw error
    }
    return token
}

export function ensureDisplayLinksToken(sessionId: string, homeDir = resolveHapiHomeDir()): string {
    const path = displayLinksTokenPath(sessionId, homeDir)
    const existing = readPublishedDisplayLinksToken(path)
    if (existing) return existing
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const token = randomBytes(32).toString('hex')
    const outcome = tryPublishExclusiveDisplayLinksToken(path, token)
    if (outcome === 'created') return token
    const peer = readPublishedDisplayLinksToken(path)
    if (peer) return peer
    // Empty legacy survivor — see module comment on empty-file recovery.
    return replaceEmptyDisplayLinksTokenFile(path, token)
}

export type DisplayLinksCredential =
    | { ok: true; token: string }
    | { ok: false; error: string }

/**
 * Load or create the session credential without throwing. Callers keep ordinary
 * MCP / agent startup alive when `$HAPI_HOME/sessions` is unwritable, then
 * surface `error` only when the operator tries to publish a link.
 */
export function resolveDisplayLinksCredential(
    sessionId: string | null | undefined,
    homeDir = resolveHapiHomeDir(),
): DisplayLinksCredential {
    if (typeof sessionId !== 'string' || !sessionId) {
        return { ok: true, token: randomBytes(32).toString('hex') }
    }
    try {
        return { ok: true, token: ensureDisplayLinksToken(sessionId, homeDir) }
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return {
            ok: false,
            error: `display_links credential unavailable (${detail}). Fix write access under HAPI_HOME/sessions, then retry.`,
        }
    }
}

export function requireDisplayLinksCredentialToken(credential: DisplayLinksCredential): string {
    if (!credential.ok) {
        throw new DisplayLinksCredentialError(credential.error)
    }
    return credential.token
}

/**
 * Cache a successful token; retry failed lookups on each publish so restoring
 * HAPI_HOME/sessions write access does not require restarting the agent.
 */
export function createDisplayLinksCredentialSource(
    sessionId: string | null | undefined,
    homeDir = resolveHapiHomeDir(),
): {
    /** Warm / log once at startup without permanently caching a failure. */
    peekStartup(): DisplayLinksCredential
    getToken(): string
} {
    let cachedToken: string | null = null
    return {
        peekStartup() {
            if (cachedToken) return { ok: true, token: cachedToken }
            const result = resolveDisplayLinksCredential(sessionId, homeDir)
            if (result.ok) cachedToken = result.token
            return result
        },
        getToken() {
            if (cachedToken) return cachedToken
            const result = resolveDisplayLinksCredential(sessionId, homeDir)
            if (result.ok) {
                cachedToken = result.token
                return cachedToken
            }
            throw new DisplayLinksCredentialError(result.error)
        },
    }
}

export class DisplayLinksCredentialError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'DisplayLinksCredentialError'
    }
}

export function readDisplayLinksToken(sessionId: string, homeDir = resolveHapiHomeDir()): string | null {
    const path = displayLinksTokenPath(sessionId, homeDir)
    if (!existsSync(path)) return null
    // May throw on EACCES/EIO — callers that must not die at boot should catch.
    const token = readFileSync(path, 'utf8').trim()
    return token || null
}

function headerValue(req: IncomingMessage, name: string): string | null {
    const raw = req.headers[name]
    if (Array.isArray(raw)) return raw[0] ?? null
    return typeof raw === 'string' ? raw : null
}

function tokensEqual(provided: string, expected: string): boolean {
    const a = createHash('sha256').update(provided, 'utf8').digest()
    const b = createHash('sha256').update(expected, 'utf8').digest()
    return timingSafeEqual(a, b)
}

export function readDisplayLinksRequestToken(req: IncomingMessage): string | null {
    const dedicated = headerValue(req, DISPLAY_LINKS_TOKEN_HEADER)?.trim()
    if (dedicated) return dedicated
    const auth = headerValue(req, 'authorization')?.trim()
    if (!auth) return null
    const match = /^Bearer\s+(\S+)$/i.exec(auth)
    return match?.[1] ?? null
}

export function assertDisplayLinksAuthorized(req: IncomingMessage, expectedToken: string): void {
    const provided = readDisplayLinksRequestToken(req)
    if (!provided || !tokensEqual(provided, expectedToken)) {
        throw new DisplayLinksUnauthorizedError()
    }
}

/** MCP tool-path auth: compare a privately injected token to the session file. */
export function assertDisplayLinksTokenValue(provided: unknown, expectedToken: string): void {
    if (typeof provided !== 'string' || !provided || !tokensEqual(provided, expectedToken)) {
        throw new DisplayLinksUnauthorizedError()
    }
}

export class DisplayLinksUnauthorizedError extends Error {
    constructor() {
        super('unauthorized')
        this.name = 'DisplayLinksUnauthorizedError'
    }
}
