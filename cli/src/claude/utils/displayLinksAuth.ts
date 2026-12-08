import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
    constants as fsConstants,
    copyFileSync,
    existsSync,
    linkSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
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
 * Exclusive link makes this first-writer-wins so the listener's cached token
 * always matches disk; last-wins is unsafe because the source caches.
 *
 * Happy path: write complete bytes to a private temp, then `linkSync` into the
 * final path so readers never observe an empty or partial file (lock-free).
 * When hard links are unavailable, mint with COPYFILE_EXCL of a complete temp
 * (first-writer-wins without an empty destination; EEXIST → adopt the peer).
 *
 * Empty credentials: no current writer can produce one (publish is
 * link-of-complete-temp or exclusive copy of a complete temp). An existing
 * empty file is therefore a legacy artifact. `purgeEmptyDisplayLinksToken`
 * removes it once at the single-owner session bootstrap (credential-source
 * construction, before publishers race). There is no concurrent recovery
 * lock — safely replacing an observed-empty inode under first-wins needs a
 * mutex, and that mutex re-grew the finding stream we deleted. If an empty
 * file is somehow still present at mint time, temp+rename-over is accepted as
 * last-wins for that vestigial path; worst case is cache-vs-disk divergence
 * and a 401 with an existing retry path.
 */

function readPublishedDisplayLinksToken(path: string): string | null {
    if (!existsSync(path)) return null
    const existing = readFileSync(path, 'utf8').trim()
    return existing || null
}

/**
 * Single-owner legacy cleanup: unlink an empty credential (and any leftover
 * `.init` lock from older tips) before publishers race. Must not run under
 * concurrency — a blind unlink can delete a live credential a peer just
 * linked. Call from session bootstrap / credential-source construction only.
 */
export function purgeEmptyDisplayLinksToken(
    sessionId: string,
    homeDir = resolveHapiHomeDir(),
): void {
    if (!sessionId) return
    const path = displayLinksTokenPath(sessionId, homeDir)
    try {
        if (existsSync(path)) {
            const existing = readFileSync(path, 'utf8').trim()
            if (!existing) unlinkSync(path)
        }
    } catch {
        // Best-effort single-owner cleanup.
    }
    try {
        rmSync(`${path}.init`, { recursive: true, force: true })
    } catch {
        // Best-effort leftover-lock cleanup.
    }
}

function writeCompleteTemp(path: string, token: string): string {
    const tmp = join(
        dirname(path),
        `.display-links-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    )
    writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
    return tmp
}

/** Lock-free first-writer-wins via hard link of a complete temp. */
function tryPublishViaLink(path: string, token: string): 'created' | 'exists' | 'unsupported' {
    const tmp = writeCompleteTemp(path, token)
    try {
        try {
            linkSync(tmp, path)
            return 'created'
        } catch (error) {
            const code = error && typeof error === 'object' && 'code' in error
                ? (error as NodeJS.ErrnoException).code
                : undefined
            if (code === 'EEXIST') return 'exists'
            if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'EINVAL') {
                return 'unsupported'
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
 * Vestigial legacy path only: an empty file survived bootstrap purge.
 * Temp + rename-over is last-wins — concurrent callers can diverge
 * cache-vs-disk (one 401 + retry). No lock: see file header.
 */
function replaceEmptyDisplayLinksTokenFile(path: string, token: string): string {
    const tmp = writeCompleteTemp(path, token)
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

/**
 * No-hard-link mint: copy a *complete* temp with COPYFILE_EXCL so the
 * destination never appears empty between create and write (unlike `wx` +
 * write). EEXIST → adopt peer; empty leftover → vestigial last-wins rename.
 */
function publishViaExclusiveCopy(path: string, token: string): string {
    const tmp = writeCompleteTemp(path, token)
    try {
        try {
            copyFileSync(tmp, path, fsConstants.COPYFILE_EXCL)
            return token
        } catch (error) {
            const code = error && typeof error === 'object' && 'code' in error
                ? (error as NodeJS.ErrnoException).code
                : undefined
            if (code === 'EEXIST') {
                const peer = readPublishedDisplayLinksToken(path)
                if (peer) return peer
                return replaceEmptyDisplayLinksTokenFile(path, token)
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

export function ensureDisplayLinksToken(sessionId: string, homeDir = resolveHapiHomeDir()): string {
    const path = displayLinksTokenPath(sessionId, homeDir)
    const existing = readPublishedDisplayLinksToken(path)
    if (existing) return existing
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const token = randomBytes(32).toString('hex')
    const linked = tryPublishViaLink(path, token)
    if (linked === 'created') return token
    if (linked === 'exists') {
        const peer = readPublishedDisplayLinksToken(path)
        if (peer) return peer
        return replaceEmptyDisplayLinksTokenFile(path, token)
    }
    return publishViaExclusiveCopy(path, token)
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
 *
 * Construction is the single-owner moment: purge any legacy empty credential
 * before the listener accepts publishers.
 */
export function createDisplayLinksCredentialSource(
    sessionId: string | null | undefined,
    homeDir = resolveHapiHomeDir(),
): {
    /** Warm / log once at startup without permanently caching a failure. */
    peekStartup(): DisplayLinksCredential
    getToken(): string
} {
    if (typeof sessionId === 'string' && sessionId) {
        purgeEmptyDisplayLinksToken(sessionId, homeDir)
    }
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
