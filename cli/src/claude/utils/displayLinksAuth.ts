import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
    type Stats,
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
 * Empty-file recovery and first publish serialize on `${path}.lock` (mkdir)
 * so two publishers cannot both unlink a live credential after the other
 * already published. The final path is only renamed into place after the
 * private temp holds the complete token (works without hard links).
 */

const TOKEN_LOCK_STALE_MS = 10_000
const TOKEN_LOCK_WAIT_MS = 5_000

/** Ownership stamp inside `${tokenPath}.lock` so unlock cannot wipe a foreign holder. */
export const DISPLAY_LINKS_LOCK_HOLDER = '.holder'

function sleepMs(ms: number): void {
    const buf = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(buf, 0, 0, ms)
}

export function writeDisplayLinksLockHolder(lockDir: string, holderToken: string): void {
    writeFileSync(join(lockDir, DISPLAY_LINKS_LOCK_HOLDER), holderToken, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
    })
}

/** Remove the lock dir only when it still carries our holder token. */
export function releaseDisplayLinksLockDir(lockDir: string, holderToken: string): void {
    try {
        const held = readFileSync(join(lockDir, DISPLAY_LINKS_LOCK_HOLDER), 'utf8')
        if (held !== holderToken) return
        rmSync(lockDir, { recursive: true, force: true })
    } catch {
        // Missing or unreadable — leave whatever is there.
    }
}

export function holdsDisplayLinksLock(lockDir: string, holderToken: string): boolean {
    try {
        return readFileSync(join(lockDir, DISPLAY_LINKS_LOCK_HOLDER), 'utf8') === holderToken
    } catch {
        return false
    }
}

function isPermanentLockFsError(error: unknown): boolean {
    const code = error && typeof error === 'object' && 'code' in error
        ? (error as NodeJS.ErrnoException).code
        : undefined
    return code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'EBUSY'
}

export type ReclaimStaleDisplayLinksLockHooks = {
    /** Test hook: runs after rename away, before inode/mtime verify + restore. */
    afterMoveBeforeVerify?: (tomb: string) => void
}

/**
 * Atomically move a stale mkdir lock aside. Returns true only when the moved
 * directory still matches the stale observation (dev/ino/mtime) — otherwise
 * restores the path (we raced a fresh holder) and returns false.
 *
 * Permanent FS errors (EACCES/EPERM/EROFS/EBUSY) are thrown so callers can
 * fail fast instead of spinning on an immovable stale lock.
 *
 * Exported for regression tests that simulate a delayed contender.
 */
export function reclaimStaleDisplayLinksLockDir(
    lockDir: string,
    observed: Pick<Stats, 'dev' | 'ino' | 'mtimeMs'>,
    hooks?: ReclaimStaleDisplayLinksLockHooks,
): boolean {
    const tomb = `${lockDir}.stale-${process.pid}-${randomBytes(6).toString('hex')}`
    try {
        renameSync(lockDir, tomb)
    } catch (error) {
        if (isPermanentLockFsError(error)) throw error
        // Another reclaimer moved it first, or transient race.
        return false
    }
    hooks?.afterMoveBeforeVerify?.(tomb)
    let moved: Stats
    try {
        moved = statSync(tomb)
    } catch {
        return false
    }
    if (
        moved.dev !== observed.dev
        || moved.ino !== observed.ino
        || moved.mtimeMs !== observed.mtimeMs
    ) {
        // We renamed a different (fresh) lock — put it back if the path is free.
        try {
            renameSync(tomb, lockDir)
        } catch {
            // Third writer filled the vacancy; leave their lock, drop the tomb.
            try {
                rmSync(tomb, { recursive: true, force: true })
            } catch {
                // Best-effort.
            }
        }
        return false
    }
    try {
        rmSync(tomb, { recursive: true, force: true })
    } catch {
        // Best-effort tomb cleanup.
    }
    return true
}

function withDisplayLinksTokenLock<T>(
    path: string,
    fn: (holderToken: string, lockDir: string) => T,
): T {
    const lockDir = `${path}.lock`
    const deadline = Date.now() + TOKEN_LOCK_WAIT_MS
    while (true) {
        try {
            mkdirSync(lockDir)
            const holderToken = randomBytes(16).toString('hex')
            writeDisplayLinksLockHolder(lockDir, holderToken)
            try {
                return fn(holderToken, lockDir)
            } finally {
                releaseDisplayLinksLockDir(lockDir, holderToken)
            }
        } catch (error) {
            const code = error && typeof error === 'object' && 'code' in error
                ? (error as NodeJS.ErrnoException).code
                : undefined
            if (code !== 'EEXIST') throw error
            try {
                const observed = statSync(lockDir)
                const age = Date.now() - observed.mtimeMs
                if (age > TOKEN_LOCK_STALE_MS) {
                    // May throw permanent FS errors; otherwise fall through to
                    // deadline + backoff (do not spin forever on immovable locks).
                    reclaimStaleDisplayLinksLockDir(lockDir, observed)
                }
            } catch (reclaimError) {
                if (isPermanentLockFsError(reclaimError)) throw reclaimError
                // Lock vanished or unreadable — retry after backoff.
            }
            if (Date.now() >= deadline) {
                throw new Error('timed out waiting for display-links token lock')
            }
            sleepMs(25)
        }
    }
}

/** Write privately, then rename into place so the final path is never empty. */
function publishDisplayLinksTokenFile(path: string, token: string): string {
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

function readPublishedDisplayLinksToken(path: string): string | null {
    if (!existsSync(path)) return null
    const existing = readFileSync(path, 'utf8').trim()
    return existing || null
}

export function ensureDisplayLinksToken(sessionId: string, homeDir = resolveHapiHomeDir()): string {
    const path = displayLinksTokenPath(sessionId, homeDir)
    const existing = readPublishedDisplayLinksToken(path)
    if (existing) return existing
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    return withDisplayLinksTokenLock(path, (holderToken, lockDir) => {
        // Re-read under the lock before removing anything — a peer may have
        // published between our unlocked empty observation and acquire.
        const underLock = readPublishedDisplayLinksToken(path)
        if (underLock) return underLock
        // Displaced holders must not unlink or publish — adopt peer's token.
        if (!holdsDisplayLinksLock(lockDir, holderToken)) {
            const peer = readPublishedDisplayLinksToken(path)
            if (peer) return peer
            throw new Error('display-links token lock lost before publish')
        }
        if (existsSync(path)) unlinkSync(path)
        if (!holdsDisplayLinksLock(lockDir, holderToken)) {
            const peer = readPublishedDisplayLinksToken(path)
            if (peer) return peer
            throw new Error('display-links token lock lost before publish')
        }
        return publishDisplayLinksTokenFile(path, randomBytes(32).toString('hex'))
    })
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
