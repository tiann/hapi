import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
    existsSync,
    linkSync,
    lstatSync,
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
 *
 * When hard links are unavailable (EXDEV/EPERM/ENOTSUP) or an empty legacy
 * file needs recovery, a narrow `${path}.init` exclusive *directory* lock
 * serializes temp+rename publish. `mkdir` is the acquire primitive; owner
 * metadata is `pid\\ntoken\\n` written exclusively inside the dir. Only the
 * owner releases it. Waiters reclaim a dead holder by renaming the dir aside
 * and verifying the moved owner still matches — restore uses rename-back,
 * which cannot overwrite a successor's mkdir on POSIX.
 *
 * Empty-file recovery: no current same-filesystem (link) writer can produce
 * an empty credential. An existing empty file is therefore legacy (older
 * versions or a crashed direct-write). Recovery runs under the init lock.
 */

const INIT_OWNER_FILE = 'owner'

const INIT_LOCK_WAIT_MS = 5_000

function sleepMs(ms: number): void {
    const buf = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(buf, 0, 0, ms)
}

function processAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

function initOwnerPath(lockDir: string): string {
    return join(lockDir, INIT_OWNER_FILE)
}

function readInitOwner(lockDir: string): string | null {
    try {
        const raw = readFileSync(initOwnerPath(lockDir), 'utf8')
        return raw.length > 0 ? raw : null
    } catch {
        // Missing owner: another process mid-acquire — treat as live.
        return null
    }
}

/**
 * Exclusive directory lock. `mkdir` is atomic; owner metadata is written with
 * `wx` so a restored foreign dir cannot be claimed. No partial owner window is
 * treated as reclaimable.
 */
function tryAcquireInitLockDir(lockDir: string, holderToken: string): boolean {
    try {
        mkdirSync(lockDir)
    } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error
            ? (error as NodeJS.ErrnoException).code
            : undefined
        if (code === 'EEXIST') return false
        throw error
    }
    const body = `${process.pid}\n${holderToken}\n`
    try {
        writeFileSync(initOwnerPath(lockDir), body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        return true
    } catch {
        // Directory is not really ours (restore raced in, or leftover junk).
        try {
            rmSync(lockDir, { recursive: true, force: true })
        } catch {
            // Best-effort.
        }
        return false
    }
}

function releaseInitLockDir(lockDir: string, holderToken: string): void {
    try {
        const raw = readInitOwner(lockDir)
        if (!raw || raw.split('\n')[1] !== holderToken) return
        rmSync(lockDir, { recursive: true, force: true })
    } catch {
        // Missing or foreign — leave it.
    }
}

/**
 * Reclaim only when the recorded holder pid is dead. Rename the lock dir aside,
 * then verify the moved owner still matches the dead observation. A mistaken
 * move of a successor's live dir is restored via rename-back — on POSIX that
 * cannot overwrite another mkdir already at the path.
 */
function reclaimDeadInitLockDir(lockDir: string): boolean {
    // Legacy file lock from older tips: move aside if the holder pid is dead.
    try {
        const st = lstatSync(lockDir)
        if (st.isFile()) {
            const observed = readFileSync(lockDir, 'utf8')
            const pid = Number.parseInt(observed.split('\n')[0] ?? '', 10)
            if (processAlive(pid)) return false
            const tomb = `${lockDir}.dead-file-${process.pid}-${randomBytes(4).toString('hex')}`
            try {
                renameSync(lockDir, tomb)
                unlinkSync(tomb)
            } catch {
                return false
            }
            return true
        }
        if (!st.isDirectory()) return false
    } catch {
        return false
    }

    const observed = readInitOwner(lockDir)
    // No owner yet → mid-acquire; never reclaim.
    if (!observed) return false
    const pid = Number.parseInt(observed.split('\n')[0] ?? '', 10)
    if (processAlive(pid)) return false
    const tomb = `${lockDir}.dead-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
        renameSync(lockDir, tomb)
    } catch {
        return false
    }
    const moved = readInitOwner(tomb)
    if (moved !== observed) {
        // Renamed a successor's lock — restore; fails safely if path is taken.
        try {
            renameSync(tomb, lockDir)
        } catch {
            // Leave tomb for the displaced holder / later sweep; do not delete.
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

function readPublishedDisplayLinksToken(path: string): string | null {
    if (!existsSync(path)) return null
    const existing = readFileSync(path, 'utf8').trim()
    return existing || null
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

/** Legacy empty recovery under the init lock — temp + rename-over. */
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
 * Serialize wx fallback + empty recovery. Waiters adopt a published peer
 * token; a live owner's lock is never deleted — only a dead holder pid is
 * reclaimed.
 */
function mintUnderInitLock(path: string, token: string): string {
    const lockDir = `${path}.init`
    const deadline = Date.now() + INIT_LOCK_WAIT_MS
    while (true) {
        const holderToken = randomBytes(16).toString('hex')
        if (tryAcquireInitLockDir(lockDir, holderToken)) {
            try {
                const underLock = readPublishedDisplayLinksToken(path)
                if (underLock) return underLock
                const linked = tryPublishViaLink(path, token)
                if (linked === 'created') return token
                // Exists (possibly empty) or no hard links: sole publisher under
                // init — temp + rename so readers never see a partial final file.
                const peer = readPublishedDisplayLinksToken(path)
                if (peer) return peer
                return replaceEmptyDisplayLinksTokenFile(path, token)
            } finally {
                releaseInitLockDir(lockDir, holderToken)
            }
        }
        const peer = readPublishedDisplayLinksToken(path)
        if (peer) return peer
        // Never yank a live owner's lock (empty-recovery rename race).
        reclaimDeadInitLockDir(lockDir)
        if (Date.now() >= deadline) {
            const stillPeer = readPublishedDisplayLinksToken(path)
            if (stillPeer) return stillPeer
            throw new Error('timed out waiting for display-links credential init')
        }
        sleepMs(25)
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
    }
    // Empty legacy file, or hard links unavailable — serialize wx / rename-over.
    return mintUnderInitLock(path, token)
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
