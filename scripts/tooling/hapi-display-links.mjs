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
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
    resolveDisplayLinksCliToken,
    resolveDisplayLinksHapiHome,
    resolveDisplayLinksHubBase,
    resolveDisplayLinksOwningSessionId,
} from './hapi-display-links-hub.mjs'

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

const HAPI_HOME = resolveDisplayLinksHapiHome()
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

/**
 * Atomic directory-entry publish of a complete temp (no-link mint + vestigial
 * empty). Never leaves empty/partial; concurrent renames are last-wins.
 * Not COPYFILE_EXCL: first-writer-wins but creates the destination before
 * copying bytes, so readers can observe a partial credential.
 */
function publishViaAtomicRename(tokenPath, token) {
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
    return readPublishedDisplayLinksToken(tokenPath) ?? token
}

/**
 * Match CLI ensureDisplayLinksToken.
 *
 * Exclusive link makes this first-writer-wins so the listener's cached token
 * always matches disk; last-wins is unsafe because the source caches.
 * Happy path is lock-free temp+linkSync; no-link / empty uses atomic rename.
 * No concurrent init lock; helper does not purge empties on every invoke.
 */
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
        return publishViaAtomicRename(tokenPath, token)
    }
    return publishViaAtomicRename(tokenPath, token)
}

const SELF_TOKENS = new Set(['self', '@self', '@me', 'current', '-'])
const LOCAL_SESSION_ONLY_ERROR =
    'display-links only supports the current local session; run inside the target HAPI-wrapped session. '
    + 'An explicit session prefix is only accepted when it matches the owning chat id '
    + '($HAPI_CURSOR_ORIGIN_SESSION_ID when set, else $HAPI_SESSION_ID).'

function assertLocalDisplayLinksTarget(sessionArg) {
    if (!sessionArg || SELF_TOKENS.has(sessionArg)) {
        return
    }
    // Same rule as CLI: origin stamp beats worker-row HAPI_SESSION_ID.
    const selfSessionId = resolveDisplayLinksOwningSessionId()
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

/** Strip only ASCII padding. Twin of shared stripDisplayLinkHrefPadding. */
function stripDisplayLinkHrefPadding(value) {
    return value.replace(/^[\t\n\x0B\f\r ]+/, '').replace(/[\t\n\x0B\f\r ]+$/, '')
}

/** True when the arg is an http(s) URL after ASCII padding is removed (quoted leading space OK). */
function looksLikeHref(value) {
    return typeof value === 'string' && /^https?:\/\//i.test(stripDisplayLinkHrefPadding(value))
}

function listDisplayLinksPaintBases(metadata) {
    if (!metadata || typeof metadata !== 'object') return []
    const out = []
    const seen = new Set()
    for (const key of ['hapiDisplayLinksUrl', 'hapiMcpUrl']) {
        const raw = metadata[key]
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim()
        if (!trimmed || seen.has(trimmed)) continue
        seen.add(trimmed)
        out.push(trimmed)
    }
    return out
}

function extractDisplayLinksPaintBase(metadata) {
    const bases = listDisplayLinksPaintBases(metadata)
    return bases.length > 0 ? bases[0] : null
}

const PAINT_BASE_RETRY_ATTEMPTS = 5
const PAINT_BASE_RETRY_DELAY_MS = 200

function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

// Arg shapes:
//   <href> [title]
//   <self-token> <href> [title]
const args = process.argv.slice(2)
let sessionArg
let href
let title
if (args.length > 0 && looksLikeHref(args[0]) && !SELF_TOKENS.has(stripDisplayLinkHrefPadding(args[0]))) {
    sessionArg = null
    // Trim so a quoted leading-space href is not treated as a session arg.
    href = stripDisplayLinkHrefPadding(args[0])
    title = args[1]
} else {
    sessionArg = args[0]
    href = typeof args[1] === 'string' ? stripDisplayLinkHrefPadding(args[1]) : args[1]
    title = args[2]
}

if (!href) {
    console.error('usage: hapi-display-links.mjs [self] <href> [title]')
    console.error('  or: HAPI_CURSOR_ORIGIN_SESSION_ID=<chat-uuid> hapi-display-links.mjs <href> [title]')
    console.error('  (non-Cursor: HAPI_SESSION_ID=<uuid>; remote Cursor: prefer origin / chat URL uuid)')
    process.exit(2)
}

try {
    assertLocalDisplayLinksTarget(sessionArg)
} catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(4)
}

// Match initializeToken: empty CLI_API_TOKEN is not an override — fall back to
// settings.json the same way the built-in `hapi display-links` command does.
const token = resolveDisplayLinksCliToken()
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

/**
 * All hub traffic refuses redirects. Token-exchange POSTs would otherwise
 * re-send the CLI access token body on cross-origin 307/308; JWT GETs would
 * accept attacker-chosen session JSON after a redirect. Same as CLI.
 */
function hubFetch(url, init = {}) {
    return fetch(url, { ...init, redirect: 'error' })
}

const authRes = await hubFetch(`${HAPI_HOST}/api/auth`, {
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
    const detailRes = await hubFetch(`${HAPI_HOST}/api/sessions/${encodeURIComponent(sessionId)}`, {
        headers: authHeaders,
    })
    if (!detailRes.ok) {
        return null
    }
    const detailBody = await detailRes.json()
    return detailBody.session ?? detailBody
}

async function listSessions() {
    const sessionsRes = await hubFetch(`${HAPI_HOST}/api/sessions?limit=500`, {
        headers: authHeaders,
    })
    const sessionsBody = await sessionsRes.json()
    return sessionsBody.sessions ?? sessionsBody
}

let session
const wantsSelf = !sessionArg || SELF_TOKENS.has(sessionArg)
const owningSessionId = resolveDisplayLinksOwningSessionId()

if (wantsSelf) {
    if (!owningSessionId) {
        console.error(
            'cannot self-resolve session: owning chat id is not set '
            + '($HAPI_CURSOR_ORIGIN_SESSION_ID or $HAPI_SESSION_ID). '
            + 'Rerun inside the target HAPI-wrapped session, or export the owning session '
            + 'environment variable for that chat (remote Cursor: prefer '
            + '$HAPI_CURSOR_ORIGIN_SESSION_ID — a bare UUID argument still needs the stamp).',
        )
        process.exit(4)
    }
    session = await fetchSessionDetail(owningSessionId)
    if (!session) {
        console.error(
            `GET /api/sessions/${owningSessionId} failed (owning chat id set but hub has no such row)`,
        )
        process.exit(4)
    }
} else {
    const looksFull = /^[0-9a-f-]{36}$/i.test(sessionArg)
    if (looksFull) {
        session = await fetchSessionDetail(sessionArg)
    }
    // Accepted self-prefix of owning chat id → detail GET only (no list scan).
    if (!session && owningSessionId && owningSessionId.startsWith(sessionArg)) {
        session = await fetchSessionDetail(owningSessionId)
        if (!session) {
            console.error(
                `GET /api/sessions/${owningSessionId} failed (accepted self prefix but hub has no such row)`,
            )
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

function isDisplayLinksLoopbackRefused(error) {
    // Node: cause.code=ECONNREFUSED. Bun: top-level ConnectionRefused / ECONNREFUSED.
    const codes = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ConnectionRefused'])
    let current = error
    for (let depth = 0; depth < 4 && current; depth++) {
        if (current && typeof current === 'object') {
            if (typeof current.code === 'string' && codes.has(current.code)) return true
            if (
                typeof current.message === 'string'
                && /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ConnectionRefused/i.test(current.message)
            ) {
                return true
            }
            current = current.cause
            continue
        }
        if (
            typeof current === 'string'
            && /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ConnectionRefused/i.test(current)
        ) {
            return true
        }
        break
    }
    return false
}

async function probeDisplayLinksPaintBase(paintBase, expectedSessionId) {
    const expected = typeof expectedSessionId === 'string' ? expectedSessionId.trim() : ''
    if (!expected) throw new Error('display-links health probe requires a session id')
    const origin = assertDisplayLinksPaintBase(paintBase)
    const url = new URL(DISPLAY_LINKS_LOCAL_PATH, origin).toString()
    const response = await hubFetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(750),
    })
    if (!response.ok) {
        throw new Error(`display-links health HTTP ${response.status}`)
    }
    let body
    try {
        body = await response.json()
    } catch {
        throw new Error('display-links health response is not JSON')
    }
    if (!body || body.ok !== true || body.sessionId !== expected) {
        throw new Error('display-links health session mismatch (stale or unrelated listener)')
    }
}

// Prefer durable listener; hapiMcpUrl can go stale after handoff. Retry when the
// listener has queued metadata but the first GET raced ahead of hub ack, or when
// reopen left a closed listener URL in hub metadata (CLI twin).
async function resolvePaintBaseWithRetry(initialSession) {
    let current = initialSession
    let lastProbeError = null
    const expectedId = typeof initialSession?.id === 'string' ? initialSession.id : ''
    for (let attempt = 0; attempt < PAINT_BASE_RETRY_ATTEMPTS; attempt++) {
        // Probe dedicated then MCP (distinct) before refresh — stale dedicated
        // must not skip a live HappyServer URL for the same session.
        const candidates = listDisplayLinksPaintBases(current?.metadata)
        for (const found of candidates) {
            try {
                await probeDisplayLinksPaintBase(found, expectedId)
                return { paintBase: found, session: current, refused: null }
            } catch (error) {
                lastProbeError = error
            }
        }
        if (attempt >= PAINT_BASE_RETRY_ATTEMPTS - 1) break
        await sleepMs(PAINT_BASE_RETRY_DELAY_MS)
        const sessionId = typeof current?.id === 'string' ? current.id : null
        if (!sessionId) break
        const refreshed = await fetchSessionDetail(sessionId)
        if (refreshed) current = refreshed
    }
    return { paintBase: null, session: current, refused: lastProbeError }
}

const paintResolved = await resolvePaintBaseWithRetry(session)
session = paintResolved.session
const paintBase = paintResolved.paintBase
if (!paintBase) {
    if (paintResolved.refused) {
        console.error(
            'session display-links listener URL is unreachable (stale loopback after reopen; restart session CLI)',
        )
    } else {
        console.error('session has no hapiDisplayLinksUrl/hapiMcpUrl metadata (restart session CLI)')
    }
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
const paintBody = JSON.stringify({
    urls: title ? [{ href, title }] : [{ href }],
    sessionId: session.id,
})
async function postPaint(credential) {
    return fetch(localUrl, {
        method: 'POST',
        redirect: 'error',
        proxy: false,
        headers: {
            'Content-Type': 'application/json',
            [DISPLAY_LINKS_TOKEN_HEADER]: credential,
        },
        body: paintBody,
    })
}
let res = await postPaint(localToken)
if (res.status === 401) {
    // Concurrent no-hard-link publish can replace the credential after this
    // process read it. Reread once and retry only when the file changed.
    const refreshed = readPublishedDisplayLinksToken(tokenPath)
    if (refreshed && refreshed !== localToken) {
        res = await postPaint(refreshed)
    }
}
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
