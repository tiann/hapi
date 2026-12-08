#!/usr/bin/env bun
/**
 * Paint tappable http(s) URL cards into a HAPI session via the session-bound
 * loopback handler (POST /display-links on hapiMcpUrl). Available on every
 * flavor that runs HappyServer; MCP discovery for display_links stays Cursor-only.
 *
 * Usage:
 *   # inside a wrapped session (self-targets via $HAPI_SESSION_ID — no list):
 *   bun scripts/tooling/hapi-display-links.mjs <href> [title]
 * Other-session / cross-runner targeting is refused (loopback handler).
 *
 * Construct landmine hosts by concatenation in the calling script ("tia"+"nn"),
 * never copy a URL from model prose. http/https only.
 */

import { randomBytes } from 'node:crypto'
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
import { homedir } from 'node:os'
import { resolveDisplayLinksHubBase } from './hapi-display-links-hub.mjs'

const HAPI_HOST = resolveDisplayLinksHubBase()

/** Match cli/src/utils/proxyEnv.ts — hub may use HTTP_PROXY; loopback paint must not. */
function ensureLoopbackProxyBypass(env = process.env) {
    const existing = env.NO_PROXY ?? env.no_proxy ?? ''
    const entries = existing
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    const present = new Set(entries.map((entry) => entry.toLowerCase()))
    if (present.has('*')) return
    for (const host of ['localhost', '127.0.0.1', '::1']) {
        if (!present.has(host)) entries.push(host)
    }
    const merged = entries.join(',')
    env.NO_PROXY = merged
    env.no_proxy = merged
}
ensureLoopbackProxyBypass()

function resolveHapiHome() {
    const override = process.env.HAPI_HOME?.trim()
    if (override) return override.replace(/^~/, homedir())
    return join(homedir(), '.hapi')
}
const HAPI_HOME = resolveHapiHome()
// Match CLI: settings live under HAPI_HOME — ignore inherited HAPI_SETTINGS so a
// stale helper-only path cannot send CLI_API_TOKEN to another hub.
const SETTINGS = join(HAPI_HOME, 'settings.json')
const DISPLAY_LINKS_LOCAL_PATH = '/display-links'
const DISPLAY_LINKS_TOKEN_HEADER = 'x-hapi-display-links-token'

function readPublishedDisplayLinksToken(tokenPath) {
    if (!existsSync(tokenPath)) return null
    const existing = readFileSync(tokenPath, 'utf8').trim()
    return existing || null
}

const INIT_LOCK_WAIT_MS = 5_000

function sleepMs(ms) {
    const buf = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(buf, 0, 0, ms)
}

function processAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch {
        return false
    }
}

const INIT_OWNER_FILE = 'owner'

function initOwnerPath(lockDir) {
    return join(lockDir, INIT_OWNER_FILE)
}

function readInitOwner(lockDir) {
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
 * `wx` so a restored foreign dir cannot be claimed.
 */
function tryAcquireInitLockDir(lockDir, holderToken) {
    try {
        mkdirSync(lockDir)
    } catch (error) {
        if (error?.code === 'EEXIST') return false
        throw error
    }
    const body = `${process.pid}\n${holderToken}\n`
    try {
        writeFileSync(initOwnerPath(lockDir), body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        return true
    } catch {
        try {
            rmSync(lockDir, { recursive: true, force: true })
        } catch {
            // Best-effort.
        }
        return false
    }
}

function releaseInitLockDir(lockDir, holderToken) {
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
 * then verify the moved owner still matches. Restore via rename-back cannot
 * overwrite a successor's mkdir on POSIX.
 */
function reclaimDeadInitLockDir(lockDir) {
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
        try {
            renameSync(tomb, lockDir)
        } catch {
            // Leave tomb; do not delete a possibly-live displaced lock.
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

function writeCompleteTemp(tokenPath, token) {
    const tmp = join(
        dirname(tokenPath),
        `.display-links-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
    )
    writeFileSync(tmp, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
    return tmp
}

function tryPublishViaLink(tokenPath, token) {
    const tmp = writeCompleteTemp(tokenPath, token)
    try {
        try {
            linkSync(tmp, tokenPath)
            return 'created'
        } catch (error) {
            if (error?.code === 'EEXIST') return 'exists'
            if (
                error?.code === 'EXDEV'
                || error?.code === 'EPERM'
                || error?.code === 'ENOTSUP'
                || error?.code === 'EINVAL'
            ) {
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

function replaceEmptyTokenFile(tokenPath, token) {
    const tmp = writeCompleteTemp(tokenPath, token)
    try {
        renameSync(tmp, tokenPath)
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
 * Match CLI ensureDisplayLinksToken.
 *
 * Exclusive link makes this first-writer-wins so the listener's cached token
 * always matches disk; last-wins is unsafe because the source caches.
 * Happy path is lock-free temp+linkSync. Empty / no-link recovery serializes
 * on `${path}.init` exclusive directory (mkdir + owner file); waiters reclaim
 * only when that pid is dead. Under the lock, publish is temp+rename.
 */
function mintUnderInitLock(tokenPath, token) {
    const lockDir = `${tokenPath}.init`
    const deadline = Date.now() + INIT_LOCK_WAIT_MS
    while (true) {
        const holderToken = randomBytes(16).toString('hex')
        if (tryAcquireInitLockDir(lockDir, holderToken)) {
            try {
                const underLock = readPublishedDisplayLinksToken(tokenPath)
                if (underLock) return underLock
                const linked = tryPublishViaLink(tokenPath, token)
                if (linked === 'created') return token
                const peer = readPublishedDisplayLinksToken(tokenPath)
                if (peer) return peer
                return replaceEmptyTokenFile(tokenPath, token)
            } finally {
                releaseInitLockDir(lockDir, holderToken)
            }
        }
        const peer = readPublishedDisplayLinksToken(tokenPath)
        if (peer) return peer
        reclaimDeadInitLockDir(lockDir)
        if (Date.now() >= deadline) {
            const stillPeer = readPublishedDisplayLinksToken(tokenPath)
            if (stillPeer) return stillPeer
            throw new Error('timed out waiting for display-links credential init')
        }
        sleepMs(25)
    }
}

function ensureDisplayLinksTokenFile(tokenPath) {
    const existing = readPublishedDisplayLinksToken(tokenPath)
    if (existing) return existing
    mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 })
    const token = randomBytes(32).toString('hex')
    const linked = tryPublishViaLink(tokenPath, token)
    if (linked === 'created') return token
    if (linked === 'exists') {
        const peer = readPublishedDisplayLinksToken(tokenPath)
        if (peer) return peer
    }
    return mintUnderInitLock(tokenPath, token)
}

const SELF_TOKENS = new Set(['self', '@self', '@me', 'current', '-'])
const LOCAL_SESSION_ONLY_ERROR =
    'display-links only supports the current local session; run inside the target HAPI-wrapped session. '
    + 'An explicit session prefix is only accepted when it matches the current $HAPI_SESSION_ID.'

function assertLocalDisplayLinksTarget(sessionArg) {
    if (!sessionArg || SELF_TOKENS.has(sessionArg)) {
        return
    }
    const selfSessionId = process.env.HAPI_SESSION_ID?.trim() ?? ''
    if (selfSessionId && (sessionArg === selfSessionId || selfSessionId.startsWith(sessionArg))) {
        return
    }
    throw new Error(LOCAL_SESSION_ONLY_ERROR)
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function assertDisplayLinksPaintBase(paintBase) {
    let parsed
    try {
        parsed = new URL(paintBase)
    } catch {
        throw new Error('display-links paint URL is invalid')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('display-links paint URL must be http(s) on loopback')
    }
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        throw new Error('display-links paint URL must be loopback (localhost / 127.0.0.1 / ::1)')
    }
    if (parsed.username || parsed.password) {
        throw new Error('display-links paint URL must not contain embedded credentials')
    }
    return parsed
}

function sessionMatchesPrefix(session, prefix) {
    if (typeof session.id === 'string' && session.id.startsWith(prefix)) {
        return true
    }
    const meta = session.metadata ?? {}
    const agentIds = [
        meta.agentSessionId,
        meta.cursorSessionId,
        meta.codexSessionId,
        meta.claudeSessionId,
        meta.geminiSessionId,
        meta.opencodeSessionId,
        meta.kimiSessionId,
    ]
    return agentIds.some((id) => typeof id === 'string' && id.startsWith(prefix))
}

function looksLikeHref(value) {
    return typeof value === 'string' && /^https?:\/\//i.test(value)
}

// Arg shapes:
//   <href> [title]
//   <self-token> <href> [title]
const args = process.argv.slice(2)
let sessionArg
let href
let title
if (args.length > 0 && looksLikeHref(args[0]) && !SELF_TOKENS.has(args[0])) {
    sessionArg = null
    href = args[0]
    title = args[1]
} else {
    sessionArg = args[0]
    href = args[1]
    title = args[2]
}

if (!href) {
    console.error('usage: hapi-display-links.mjs [self] <href> [title]')
    console.error('  or: HAPI_SESSION_ID=<uuid> hapi-display-links.mjs <href> [title]')
    process.exit(2)
}

try {
    assertLocalDisplayLinksTarget(sessionArg)
} catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(4)
}

const token = process.env.CLI_API_TOKEN ?? JSON.parse(readFileSync(SETTINGS, 'utf8')).cliApiToken
if (!token) {
    console.error('missing CLI_API_TOKEN env and no cliApiToken in settings')
    process.exit(2)
}

function loadExtraHeaders() {
    const envRaw = process.env.HAPI_EXTRA_HEADERS_JSON
    if (envRaw !== undefined) {
        try {
            const parsed = JSON.parse(envRaw)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return Object.fromEntries(
                    Object.entries(parsed).filter((entry) => typeof entry[1] === 'string'),
                )
            }
        } catch {
            // ignore malformed env JSON; match CLI parseExtraHeaders fail-closed-to-empty
        }
        return {}
    }
    try {
        const settings = JSON.parse(readFileSync(SETTINGS, 'utf8'))
        const extra = settings.extraHeaders
        if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
            return Object.fromEntries(
                Object.entries(extra).filter((entry) => typeof entry[1] === 'string'),
            )
        }
    } catch {
        // settings already parsed for token; missing extraHeaders is fine
    }
    return {}
}

const extraHeaders = loadExtraHeaders()
function withHubHeaders(base) {
    return { ...extraHeaders, ...base }
}

const authRes = await fetch(`${HAPI_HOST}/api/auth`, {
    method: 'POST',
    headers: withHubHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ accessToken: token }),
})
if (!authRes.ok) {
    console.error('auth failed', authRes.status)
    process.exit(3)
}
const { token: jwt } = await authRes.json()
const authHeaders = withHubHeaders({ Authorization: `Bearer ${jwt}` })

async function fetchSessionDetail(sessionId) {
    const detailRes = await fetch(`${HAPI_HOST}/api/sessions/${encodeURIComponent(sessionId)}`, {
        headers: authHeaders,
    })
    if (!detailRes.ok) {
        return null
    }
    const detailBody = await detailRes.json()
    return detailBody.session ?? detailBody
}

async function listSessions() {
    const sessionsRes = await fetch(`${HAPI_HOST}/api/sessions?limit=500`, {
        headers: authHeaders,
    })
    const sessionsBody = await sessionsRes.json()
    return sessionsBody.sessions ?? sessionsBody
}

let session
const wantsSelf = !sessionArg || SELF_TOKENS.has(sessionArg)
const hapiSessionId = process.env.HAPI_SESSION_ID?.trim()

if (wantsSelf) {
    if (!hapiSessionId) {
        console.error(
            'cannot self-resolve session: $HAPI_SESSION_ID is not set. '
            + 'Run inside the target HAPI-wrapped session (self-target). '
            + 'An explicit session prefix is only accepted when it matches the current $HAPI_SESSION_ID.',
        )
        process.exit(4)
    }
    session = await fetchSessionDetail(hapiSessionId)
    if (!session) {
        console.error(`GET /api/sessions/${hapiSessionId} failed (HAPI_SESSION_ID set but hub has no such row)`)
        process.exit(4)
    }
} else {
    const looksFull = /^[0-9a-f-]{36}$/i.test(sessionArg)
    if (looksFull) {
        session = await fetchSessionDetail(sessionArg)
    }
    // Accepted self-prefix of $HAPI_SESSION_ID → detail GET only (no list scan).
    if (!session && hapiSessionId && hapiSessionId.startsWith(sessionArg)) {
        session = await fetchSessionDetail(hapiSessionId)
        if (!session) {
            console.error(`GET /api/sessions/${hapiSessionId} failed (accepted self prefix but hub has no such row)`)
            process.exit(4)
        }
    }
    if (!session) {
        const sessions = await listSessions()
        const matches = sessions.filter((candidate) => sessionMatchesPrefix(candidate, sessionArg))
        if (matches.length !== 1) {
            console.error(
                matches.length === 0
                    ? `no session for prefix ${sessionArg} (use HAPI session id from /sessions/<uuid>, not cursorSessionId alone)`
                    : `ambiguous session prefix ${sessionArg} (${matches.length} matches); use a full HAPI session id`,
            )
            process.exit(4)
        }
        const listed = matches[0]
        session = await fetchSessionDetail(listed.id) ?? listed
    }
}

// Prefer durable session listener; hapiMcpUrl can be a closed bridge after handoff.
const paintBase = (typeof session.metadata?.hapiDisplayLinksUrl === 'string' && session.metadata.hapiDisplayLinksUrl.trim())
    ? session.metadata.hapiDisplayLinksUrl.trim()
    : (typeof session.metadata?.hapiMcpUrl === 'string' && session.metadata.hapiMcpUrl.trim()
        ? session.metadata.hapiMcpUrl.trim()
        : null)
if (!paintBase) {
    console.error('session has no hapiDisplayLinksUrl/hapiMcpUrl metadata (restart session CLI)')
    process.exit(5)
}
let paintOrigin
try {
    paintOrigin = assertDisplayLinksPaintBase(paintBase)
} catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(5)
}

const tokenPath = join(HAPI_HOME, 'sessions', session.id, 'display-links.token')
let localToken = ''
try {
    localToken = ensureDisplayLinksTokenFile(tokenPath)
} catch (error) {
    console.error(`session display-links credential unavailable (${error instanceof Error ? error.message : error})`)
    process.exit(5)
}

const localUrl = new URL(DISPLAY_LINKS_LOCAL_PATH, paintOrigin).toString()
console.error(`hapi-display-links: session=${session.id} local=${localUrl}`)

// proxy: false — Bun otherwise honors HTTP_PROXY for loopback and can leak the
// session display-links token to the proxy (CLI gets the same via runCli NO_PROXY).
const res = await fetch(localUrl, {
    method: 'POST',
    redirect: 'error',
    proxy: false,
    headers: {
        'Content-Type': 'application/json',
        [DISPLAY_LINKS_TOKEN_HEADER]: localToken,
    },
    body: JSON.stringify({
        urls: title ? [{ href, title }] : [{ href }],
        sessionId: session.id,
    }),
})
const bodyText = await res.text()
let body
try {
    body = JSON.parse(bodyText)
} catch {
    body = bodyText
}
if (!res.ok) {
    console.error(typeof body === 'object' && body?.error ? body.error : bodyText || `HTTP ${res.status}`)
    process.exit(6)
}
console.log(typeof body === 'string' ? body : JSON.stringify(body, null, 2))
