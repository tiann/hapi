import chalk from 'chalk'
import {
    assertValidDisplayLinksHubUrl,
    DISPLAY_LINKS_LOCAL_PATH,
    parseDisplayLinksToolInput,
    stripDisplayLinkHrefPadding,
} from '@hapi/protocol'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import {
    DISPLAY_LINKS_TOKEN_HEADER,
    displayLinksCredentialAccessible,
    ensureDisplayLinksToken,
    readDisplayLinksToken,
} from '@/claude/utils/displayLinksAuth'
import { resolveDisplayLinksOwningSessionId } from '@/agent/hapiSessionEnv'
import { configuration } from '@/configuration'
import { readSettings } from '@/persistence'
import { initializeApiUrl, warnIfTokenSentCleartext } from '@/ui/apiUrlInit'
import { initializeExtraHeaders } from '@/ui/extraHeadersInit'
import { initializeToken } from '@/ui/tokenInit'
import type { CommandDefinition } from './types'

const SELF_TOKENS = new Set(['self', '@self', '@me', 'current', '-'])
const LOCAL_SESSION_ONLY_ERROR =
    'display-links only supports the current local session; run inside the target HAPI-wrapped session. '
    + 'An explicit session prefix is only accepted when it matches the owning chat id '
    + '($HAPI_CURSOR_ORIGIN_SESSION_ID when set, else $HAPI_SESSION_ID).'

/**
 * hapiMcpUrl is loopback on the owning CLI. Opening it for another hub session
 * hits the caller host (wrong server / coincident port). Self tokens and the
 * owning chat id (full id or prefix) are the only safe targets — not a
 * remote-Cursor worker-row $HAPI_SESSION_ID when origin is stamped.
 */
export function assertLocalDisplayLinksTarget(
    sessionArg: string | null,
    selfSessionId: string = resolveDisplayLinksOwningSessionId(),
): void {
    if (!sessionArg || SELF_TOKENS.has(sessionArg)) {
        return
    }
    if (selfSessionId && (sessionArg === selfSessionId || selfSessionId.startsWith(sessionArg))) {
        return
    }
    throw new Error(LOCAL_SESSION_ONLY_ERROR)
}

/**
 * Match standalone helper: a present HAPI_API_URL (including blank/invalid) is
 * not unset. `initializeApiUrl` treats `""` as absent (falsy) and falls through
 * to settings — which would POST CLI_API_TOKEN to the wrong hub. Refuse before
 * auth. Does not harden `configuration.apiUrl` / `initializeApiUrl` itself
 * (core CLI fall-through is a separate follow-up, same class as the
 * configuration singleton mkdir note).
 */
export function assertNonBlankHapiApiUrlOverride(
    env: NodeJS.ProcessEnv = process.env,
): void {
    if (typeof env.HAPI_API_URL === 'string') {
        assertValidDisplayLinksHubUrl(env.HAPI_API_URL, 'HAPI_API_URL')
    }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function isLoopbackHostname(hostname: string): boolean {
    return LOOPBACK_HOSTS.has(hostname.toLowerCase())
}

/**
 * Publishing posts the session display-links token. Metadata can name any URL;
 * only literal loopback HTTP(S) bases are allowed. Hub and paint fetches must
 * not follow redirects off-box — use {@link displayLinksHubFetch} / paint `redirect:'error'`.
 */
export function assertDisplayLinksPaintBase(paintBase: string): URL {
    let parsed: URL
    try {
        parsed = new URL(paintBase)
    } catch {
        throw new Error('display-links paint URL is invalid')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('display-links paint URL must be http(s) on loopback')
    }
    if (!isLoopbackHostname(parsed.hostname)) {
        throw new Error('display-links paint URL must be loopback (localhost / 127.0.0.1 / ::1)')
    }
    if (parsed.username || parsed.password) {
        throw new Error('display-links paint URL must not contain embedded credentials')
    }
    return parsed
}

type ParsedDisplayLinksArgs = {
    help: boolean
    sessionArg: string | null
    href: string
    title?: string
}

export function parseDisplayLinksArgs(args: string[]): ParsedDisplayLinksArgs {
    if (args.includes('--help') || args.includes('-h')) {
        return { help: true, sessionArg: null, href: '' }
    }

    if (args.some((arg) => arg === '--href' || arg.startsWith('--href='))) {
        throw new Error('href is positional; usage: hapi display-links [<session>|self] <href> [title]')
    }

    if (args.length === 0) {
        throw new Error('missing href; usage: hapi display-links [<session>|self] <href> [title]')
    }

    const firstLooksLikeHref = looksLikeHref(args[0] ?? '')
    if (firstLooksLikeHref) {
        return {
            help: false,
            sessionArg: null,
            // Trim so a quoted leading-space href is not treated as a session arg
            // and still reaches the shared URL parser as a clean http(s) string.
            href: stripDisplayLinkHrefPadding(args[0] ?? ''),
            title: args[1],
        }
    }

    if (args.length < 2) {
        throw new Error('missing href; usage: hapi display-links [<session>|self] <href> [title]')
    }

    return {
        help: false,
        sessionArg: args[0] ?? null,
        href: stripDisplayLinkHrefPadding(args[1] ?? ''),
        title: args[2],
    }
}

/** True when the arg is an http(s) URL after trimming (quoted leading space OK). */
export function looksLikeHref(value: string): boolean {
    return /^https?:\/\//i.test(stripDisplayLinkHrefPadding(value))
}

/**
 * Distinct paint bases in preference order: durable dedicated listener first,
 * then HappyServer / MCP loopback. Same origin listed once.
 */
export function listDisplayLinksPaintBases(
    metadata: Record<string, unknown> | null | undefined,
): string[] {
    if (!metadata) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const key of ['hapiDisplayLinksUrl', 'hapiMcpUrl'] as const) {
        const raw = metadata[key]
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim()
        if (!trimmed || seen.has(trimmed)) continue
        seen.add(trimmed)
        out.push(trimmed)
    }
    return out
}

/** Prefer durable listener URL; fall back to hapiMcpUrl. */
export function extractDisplayLinksPaintBase(
    metadata: Record<string, unknown> | null | undefined,
): string | null {
    return listDisplayLinksPaintBases(metadata)[0] ?? null
}

const PAINT_BASE_RETRY_ATTEMPTS = 5
const PAINT_BASE_RETRY_DELAY_MS = 200

function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * True when fetch failed because nothing is listening on the paint loopback.
 * Covers Node (`cause.code=ECONNREFUSED`) and Bun (`code=ConnectionRefused` /
 * top-level `ECONNREFUSED` — oven-sh/bun#44282 / #34397).
 */
export function isDisplayLinksLoopbackRefused(error: unknown): boolean {
    const codes = new Set([
        'ECONNREFUSED',
        'ECONNRESET',
        'EHOSTUNREACH',
        'ConnectionRefused',
    ])
    let current: unknown = error
    for (let depth = 0; depth < 4 && current; depth++) {
        if (typeof current === 'object' && current !== null) {
            const record = current as { code?: unknown, cause?: unknown, message?: unknown }
            if (typeof record.code === 'string' && codes.has(record.code)) return true
            const message = typeof record.message === 'string' ? record.message : ''
            if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ConnectionRefused/i.test(message)) {
                return true
            }
            current = record.cause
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

/**
 * Prove the paint listener is *this* session's display-links endpoint — not an
 * unrelated HTTP service that reused the closed port. Requires GET health JSON
 * `{ ok: true, sessionId }` matching the expected session. Timeout and refused
 * both fail (refresh metadata); do not treat them as success.
 */
export async function probeDisplayLinksPaintBase(
    paintBase: string,
    expectedSessionId: string,
    fetchImpl: typeof fetch = fetch,
): Promise<void> {
    const expected = expectedSessionId.trim()
    if (!expected) {
        throw new Error('display-links health probe requires a session id')
    }
    const origin = assertDisplayLinksPaintBase(paintBase)
    const url = new URL(DISPLAY_LINKS_LOCAL_PATH, origin).toString()
    const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(750),
    })
    if (!response.ok) {
        throw new Error(`display-links health HTTP ${response.status}`)
    }
    let body: unknown
    try {
        body = await response.json()
    } catch {
        throw new Error('display-links health response is not JSON')
    }
    const record = body && typeof body === 'object' ? body as Record<string, unknown> : null
    if (!record || record.ok !== true || record.sessionId !== expected) {
        throw new Error('display-links health session mismatch (stale or unrelated listener)')
    }
}

/**
 * Ask the selected listener whether it accepts this terminal's credential.
 * Does not paint a card. A missing token cannot be proven accepted.
 */
export async function probeDisplayLinksCredentialAccepted(
    paintBase: string,
    expectedSessionId: string,
    token: string,
    fetchImpl: typeof fetch = fetch,
): Promise<void> {
    const expected = expectedSessionId.trim()
    if (!expected) {
        throw new Error('display-links credential probe requires a session id')
    }
    if (!token) {
        throw new Error('display-links credential probe requires a token')
    }
    const origin = assertDisplayLinksPaintBase(paintBase)
    const url = new URL(DISPLAY_LINKS_LOCAL_PATH, origin).toString()
    const response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        headers: { [DISPLAY_LINKS_TOKEN_HEADER]: token },
        signal: AbortSignal.timeout(750),
    })
    if (response.status === 401) {
        throw new Error('display-links listener rejected this terminal credential')
    }
    if (!response.ok) {
        throw new Error(`display-links credential probe HTTP ${response.status}`)
    }
    let body: unknown
    try {
        body = await response.json()
    } catch {
        throw new Error('display-links credential probe response is not JSON')
    }
    const record = body && typeof body === 'object' ? body as Record<string, unknown> : null
    if (!record || record.ok !== true || record.sessionId !== expected || record.credential !== 'accepted') {
        throw new Error('display-links listener did not accept this terminal credential')
    }
}

/**
 * Loopback metadata is queued at listener start — a session GET can race ahead
 * of the hub acknowledgement, or still report a closed listener's URL after
 * reopen. Boundedly refresh until a reachable paint URL appears.
 */
export async function resolveDisplayLinksPaintBaseWithRetry(options: {
    session: Record<string, unknown>
    hubBase: string
    headers: Record<string, string>
    fetchDetail?: (
        hubBase: string,
        sessionId: string,
        headers: Record<string, string>,
    ) => Promise<Record<string, unknown> | null>
    sleep?: (ms: number) => Promise<void>
    attempts?: number
    delayMs?: number
    /** When set, a nonempty URL that fails this probe is treated as stale. */
    probe?: (paintBase: string) => Promise<void>
}): Promise<{ paintBase: string, session: Record<string, unknown> }> {
    const attempts = options.attempts ?? PAINT_BASE_RETRY_ATTEMPTS
    const delayMs = options.delayMs ?? PAINT_BASE_RETRY_DELAY_MS
    const sleep = options.sleep ?? sleepMs
    const fetchDetail = options.fetchDetail ?? fetchSessionDetail
    const probe = options.probe
    let session = options.session
    let lastProbeError: unknown = null

    for (let attempt = 0; attempt < attempts; attempt++) {
        const metadata = session.metadata && typeof session.metadata === 'object'
            ? session.metadata as Record<string, unknown>
            : {}
        // Probe each distinct candidate (dedicated, then MCP) before refreshing —
        // a stale hapiDisplayLinksUrl must not skip a live hapiMcpUrl for the
        // same session (HappyServer serves the same health/publish routes).
        const candidates = listDisplayLinksPaintBases(metadata)
        for (const paintBase of candidates) {
            if (!probe) {
                return { paintBase, session }
            }
            try {
                await probe(paintBase)
                return { paintBase, session }
            } catch (error) {
                // Refused, timeout, wrong HTTP, or session mismatch — try the
                // next candidate, then refresh within the same budget.
                lastProbeError = error
            }
        }
        if (attempt >= attempts - 1) break
        await sleep(delayMs)
        const sessionId = typeof session.id === 'string' ? session.id : null
        if (!sessionId) break
        const refreshed = await fetchDetail(options.hubBase, sessionId, options.headers)
        if (refreshed) session = refreshed
    }

    if (lastProbeError) {
        throw new Error(
            'session display-links listener URL is unreachable (stale loopback after reopen; restart session CLI)',
            { cause: lastProbeError },
        )
    }
    throw new Error('session has no hapiDisplayLinksUrl/hapiMcpUrl metadata (restart session CLI)')
}

/** Recovery copy when neither owning-session env is set (do not suggest a bare UUID). */
export const MISSING_OWNING_SESSION_STAMP_ERROR =
    'cannot self-resolve session: owning chat id is not set '
    + '($HAPI_CURSOR_ORIGIN_SESSION_ID or $HAPI_SESSION_ID). '
    + 'Rerun inside the target HAPI-wrapped session, or export the owning session '
    + 'environment variable for that chat (remote Cursor: prefer '
    + '$HAPI_CURSOR_ORIGIN_SESSION_ID — a bare UUID argument still needs the stamp).'

function showHelp(): void {
    console.log(`
${chalk.bold('hapi display-links')} - Paint tappable http(s) URL cards into a HAPI session

${chalk.bold('Usage:')}
  hapi display-links <href> [title]
  hapi display-links self <href> [title]

${chalk.bold('Notes:')}
  Uses this process's session loopback handler (POST ${DISPLAY_LINKS_LOCAL_PATH} on
  durable hapiDisplayLinksUrl, falling back to hapiMcpUrl).
  Survives local↔remote handoffs. MCP discovery for display_links stays Cursor-only.
  Does not create a user turn. Other-session / cross-runner targeting is refused.
  Construct landmine hosts by concatenation in the calling script ("tia"+"nn"), never from model prose.
  urls are http/https only. javascript/data/vbscript/file are rejected.

${chalk.bold('Env:')}
  HAPI_CURSOR_ORIGIN_SESSION_ID (Cursor owning chat; preferred) or HAPI_SESSION_ID,
  HAPI_API_URL / CLI_API_TOKEN
`)
}

/**
 * POST the session credential. On an explicit 401, reread the published token
 * and retry once if a concurrent no-hard-link publisher replaced it.
 */
export async function postDisplayLinksPaint(
    localUrl: string,
    token: string,
    payload: unknown,
    rereadToken: () => string | null,
    fetchImpl: typeof fetch = fetch,
): Promise<Response> {
    const post = (credential: string) => fetchImpl(localUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
            'Content-Type': 'application/json',
            [DISPLAY_LINKS_TOKEN_HEADER]: credential,
        },
        body: JSON.stringify(payload),
    })
    const first = await post(token)
    if (first.status !== 401) return first
    const refreshed = rereadToken()?.trim() || null
    if (!refreshed || refreshed === token) return first
    return post(refreshed)
}

function sessionMatchesPrefix(session: { id?: string; metadata?: Record<string, unknown> }, prefix: string): boolean {
    if (typeof session.id === 'string' && session.id.startsWith(prefix)) return true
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

export function displayLinksAuthRequestHeaders(): Record<string, string> {
    return buildHubRequestHeaders({ 'Content-Type': 'application/json' })
}

export function displayLinksSessionRequestHeaders(jwt: string): Record<string, string> {
    return buildHubRequestHeaders({ Authorization: `Bearer ${jwt}` })
}

/**
 * All hub traffic refuses redirects. Token-exchange POSTs would otherwise
 * re-send the CLI access token body on cross-origin 307/308; JWT GETs would
 * accept attacker-chosen session JSON after a redirect. Same as the helper.
 */
export function displayLinksHubFetch(url: string, init: RequestInit = {}): Promise<Response> {
    return fetch(url, { ...init, redirect: 'error' })
}

export type DisplayLinksCredentialState = {
    accessible: boolean
    token: string | null
    absent: boolean
}

export type DisplayLinksHubContext = {
    hubBase: string
    cliToken: string
    jwt: string
    headers: Record<string, string>
}

export type DisplayLinksPublishContext = DisplayLinksHubContext & {
    owningSessionId: string | null
    session: Record<string, unknown> | null
    candidates: string[]
    credential: DisplayLinksCredentialState
}

function credentialStateFor(sessionId: string | null): DisplayLinksCredentialState {
    if (!sessionId) {
        return { accessible: false, token: null, absent: true }
    }
    const accessible = displayLinksCredentialAccessible(sessionId)
    let token: string | null = null
    try {
        token = readDisplayLinksToken(sessionId)
    } catch {
        token = null
    }
    return { accessible, token, absent: !token }
}

function candidatesFor(session: Record<string, unknown> | null): string[] {
    const metadata = session?.metadata && typeof session.metadata === 'object'
        ? session.metadata as Record<string, unknown>
        : null
    return listDisplayLinksPaintBases(metadata)
}

/**
 * Resolve hub base, token, and session headers the way publishing does.
 * Interactive mode may prompt for a missing token. Diagnostic mode stays
 * non-interactive and treats an empty CLI_API_TOKEN as absent.
 */
export async function resolveDisplayLinksHubContext(interactive: boolean): Promise<DisplayLinksHubContext> {
    assertNonBlankHapiApiUrlOverride()
    if (interactive) {
        await initializeToken()
    } else {
        await initializeApiUrl()
        await initializeExtraHeaders()
        if (!configuration.cliApiToken) {
            const settings = await readSettings()
            if (settings.cliApiToken) {
                configuration._setCliApiToken(settings.cliApiToken)
            }
        }
    }
    const cliToken = configuration.cliApiToken || ''
    if (!cliToken) {
        throw new Error('CLI_API_TOKEN missing')
    }
    const hubBase = assertValidDisplayLinksHubUrl(configuration.apiUrl, 'configuration.apiUrl')
    // The token travels in this request's body, so the header builder never sees it.
    warnIfTokenSentCleartext(hubBase)
    const authRes = await displayLinksHubFetch(`${hubBase}/api/auth`, {
        method: 'POST',
        headers: displayLinksAuthRequestHeaders(),
        body: JSON.stringify({ accessToken: cliToken }),
    })
    if (!authRes.ok) {
        throw new Error(`auth failed (${authRes.status})`)
    }
    const body = await authRes.json() as { token?: string }
    if (!body.token) {
        throw new Error('auth failed (missing JWT)')
    }
    return {
        hubBase,
        cliToken,
        jwt: body.token,
        headers: displayLinksSessionRequestHeaders(body.token),
    }
}

/**
 * Fully resolved publish context shared by `hapi display-links` and doctor.
 * Doctor derives none of the hub, session, candidate, or credential inputs.
 */
export async function resolveDisplayLinksPublishContext(options: {
    interactive: boolean
    sessionArg?: string | null
    requireSession?: boolean
}): Promise<DisplayLinksPublishContext> {
    const hub = await resolveDisplayLinksHubContext(options.interactive)
    let session: Record<string, unknown> | null = null
    let owningSessionId = resolveDisplayLinksOwningSessionId().trim() || null
    try {
        session = await resolveSession(hub.hubBase, options.sessionArg ?? null, hub.headers)
        if (typeof session.id === 'string' && session.id) {
            owningSessionId = session.id
        }
    } catch (error) {
        if (options.requireSession) {
            throw error
        }
        session = null
    }
    const credentialId = typeof session?.id === 'string' ? session.id : owningSessionId
    return {
        ...hub,
        owningSessionId,
        session,
        candidates: candidatesFor(session),
        credential: credentialStateFor(session ? credentialId : owningSessionId),
    }
}

async function fetchSessionDetail(
    hubBase: string,
    sessionId: string,
    headers: Record<string, string>,
): Promise<Record<string, unknown> | null> {
    const res = await displayLinksHubFetch(`${hubBase}/api/sessions/${encodeURIComponent(sessionId)}`, { headers })
    if (!res.ok) return null
    const body = await res.json() as { session?: Record<string, unknown> } & Record<string, unknown>
    return body.session ?? body
}

async function resolveSession(
    hubBase: string,
    sessionArg: string | null,
    headers: Record<string, string>,
): Promise<Record<string, unknown>> {
    const wantsSelf = !sessionArg || SELF_TOKENS.has(sessionArg)
    // Owning chat row — never a remote-Cursor worker id when origin is stamped.
    const owningSessionId = resolveDisplayLinksOwningSessionId()

    if (wantsSelf) {
        if (!owningSessionId) {
            throw new Error(MISSING_OWNING_SESSION_STAMP_ERROR)
        }
        const session = await fetchSessionDetail(hubBase, owningSessionId, headers)
        if (!session) {
            throw new Error(
                `GET /api/sessions/${owningSessionId} failed (owning chat id set but hub has no such row)`
            )
        }
        return session
    }

    const looksFull = /^[0-9a-f-]{36}$/i.test(sessionArg)
    if (looksFull) {
        const session = await fetchSessionDetail(hubBase, sessionArg, headers)
        if (session) return session
    }

    // Accepted self-prefix of owning chat id → detail GET only (no list scan).
    if (owningSessionId && owningSessionId.startsWith(sessionArg)) {
        const session = await fetchSessionDetail(hubBase, owningSessionId, headers)
        if (!session) {
            throw new Error(
                `GET /api/sessions/${owningSessionId} failed (accepted self prefix but hub has no such row)`
            )
        }
        return session
    }

    const listRes = await displayLinksHubFetch(`${hubBase}/api/sessions?limit=500`, { headers })
    const listBody = await listRes.json() as { sessions?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
    const sessions = Array.isArray(listBody) ? listBody : (listBody.sessions ?? [])
    const matches = sessions.filter((candidate) => sessionMatchesPrefix(candidate, sessionArg))
    if (matches.length !== 1) {
        throw new Error(
            matches.length === 0
                ? `no session for prefix ${sessionArg}`
                : `ambiguous session prefix ${sessionArg} (${matches.length} matches)`
        )
    }
    const listed = matches[0]!
    const id = typeof listed.id === 'string' ? listed.id : sessionArg
    return await fetchSessionDetail(hubBase, id, headers) ?? listed
}

export async function handleDisplayLinksCommand(args: string[]): Promise<void> {
    const parsed = parseDisplayLinksArgs(args)
    if (parsed.help) {
        showHelp()
        return
    }

    const toolArgs = parseDisplayLinksToolInput({
        urls: parsed.title ? [{ href: parsed.href, title: parsed.title }] : [{ href: parsed.href }],
    })

    assertLocalDisplayLinksTarget(parsed.sessionArg)
    // Normalize once (trim + strip trailing /) and reuse for auth + session GETs.
    // initializeApiUrl fall-through stays unhardened (core follow-up); this only
    // gates display-links paths.
    const context = await resolveDisplayLinksPublishContext({
        interactive: true,
        sessionArg: parsed.sessionArg,
        requireSession: true,
    })
    const initialSession = context.session
    if (!initialSession) {
        throw new Error('resolved session is missing id')
    }
    const owningId = typeof initialSession.id === 'string' ? initialSession.id : null
    if (!owningId) {
        throw new Error('resolved session is missing id')
    }
    // Prefer durable listener; hapiMcpUrl can go stale after handoff. Retry when
    // metadata is pending, or when the probe rejects a closed / unrelated port.
    const { paintBase, session } = await resolveDisplayLinksPaintBaseWithRetry({
        session: initialSession,
        hubBase: context.hubBase,
        headers: context.headers,
        probe: (base) => probeDisplayLinksPaintBase(base, owningId),
    })
    const paintOrigin = assertDisplayLinksPaintBase(paintBase)

    const sessionId = typeof session.id === 'string' ? session.id : owningId
    let localToken: string
    try {
        localToken = ensureDisplayLinksToken(sessionId)
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`session display-links credential unavailable (${detail})`)
    }
    const localUrl = new URL(DISPLAY_LINKS_LOCAL_PATH, paintOrigin).toString()
    console.error(`hapi display-links: session=${sessionId} local=${localUrl}`)

    const res = await postDisplayLinksPaint(
        localUrl,
        localToken,
        {
            urls: toolArgs.urls,
            sessionId,
        },
        () => readDisplayLinksToken(sessionId),
    )
    const bodyText = await res.text()
    let body: unknown = bodyText
    try {
        body = JSON.parse(bodyText) as unknown
    } catch {
        // keep raw text
    }
    if (!res.ok) {
        const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
            ? (body as { error: string }).error
            : bodyText || `HTTP ${res.status}`
        throw new Error(message)
    }
    console.log(typeof body === 'string' ? body : JSON.stringify(body, null, 2))
}

export const displayLinksCommand: CommandDefinition = {
    name: 'display-links',
    requiresRuntimeAssets: false,
    run: async ({ commandArgs }) => {
        try {
            await handleDisplayLinksCommand(commandArgs)
        } catch (error) {
            console.error(
                chalk.red('hapi display-links:'),
                error instanceof Error ? error.message : 'Unknown error'
            )
            process.exit(1)
        }
    }
}
