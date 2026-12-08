import chalk from 'chalk'
import { DISPLAY_LINKS_LOCAL_PATH, parseDisplayLinksToolInput } from '@hapi/protocol'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import {
    DISPLAY_LINKS_TOKEN_HEADER,
    ensureDisplayLinksToken,
} from '@/claude/utils/displayLinksAuth'
import { configuration } from '@/configuration'
import { initializeToken } from '@/ui/tokenInit'
import type { CommandDefinition } from './types'

const SELF_TOKENS = new Set(['self', '@self', '@me', 'current', '-'])
const LOCAL_SESSION_ONLY_ERROR =
    'display-links only supports the current local session; run inside the target HAPI-wrapped session. '
    + 'An explicit session prefix is only accepted when it matches the current $HAPI_SESSION_ID.'

/**
 * hapiMcpUrl is loopback on the owning CLI. Opening it for another hub session
 * hits the caller host (wrong server / coincident port). Self tokens and the
 * current $HAPI_SESSION_ID (full id or prefix) are the only safe targets.
 */
export function assertLocalDisplayLinksTarget(
    sessionArg: string | null,
    selfSessionId: string = process.env.HAPI_SESSION_ID?.trim() ?? ''
): void {
    if (!sessionArg || SELF_TOKENS.has(sessionArg)) {
        return
    }
    if (selfSessionId && (sessionArg === selfSessionId || selfSessionId.startsWith(sessionArg))) {
        return
    }
    throw new Error(LOCAL_SESSION_ONLY_ERROR)
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function isLoopbackHostname(hostname: string): boolean {
    return LOOPBACK_HOSTS.has(hostname.toLowerCase())
}

/**
 * Publishing posts the session display-links token. Metadata can name any URL;
 * only literal loopback HTTP(S) bases are allowed, and fetch must not follow
 * redirects off-box.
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
            href: args[0]!,
            title: args[1],
        }
    }

    if (args.length < 2) {
        throw new Error('missing href; usage: hapi display-links [<session>|self] <href> [title]')
    }

    return {
        help: false,
        sessionArg: args[0] ?? null,
        href: args[1]!,
        title: args[2],
    }
}

function looksLikeHref(value: string): boolean {
    return /^https?:\/\//i.test(value)
}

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
  HAPI_SESSION_ID (self-target), HAPI_API_URL / CLI_API_TOKEN
`)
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

async function authHeaders(): Promise<Record<string, string>> {
    const accessToken = getAuthToken()
    const authRes = await fetch(`${configuration.apiUrl}/api/auth`, {
        method: 'POST',
        headers: displayLinksAuthRequestHeaders(),
        body: JSON.stringify({ accessToken }),
    })
    if (!authRes.ok) {
        throw new Error(`auth failed (${authRes.status})`)
    }
    const body = await authRes.json() as { token?: string }
    if (!body.token) {
        throw new Error('auth failed (missing JWT)')
    }
    return displayLinksSessionRequestHeaders(body.token)
}

async function fetchSessionDetail(sessionId: string, headers: Record<string, string>): Promise<Record<string, unknown> | null> {
    const res = await fetch(`${configuration.apiUrl}/api/sessions/${encodeURIComponent(sessionId)}`, { headers })
    if (!res.ok) return null
    const body = await res.json() as { session?: Record<string, unknown> } & Record<string, unknown>
    return body.session ?? body
}

async function resolveSession(
    sessionArg: string | null,
    headers: Record<string, string>
): Promise<Record<string, unknown>> {
    const wantsSelf = !sessionArg || SELF_TOKENS.has(sessionArg)
    const hapiSessionId = process.env.HAPI_SESSION_ID?.trim()

    if (wantsSelf) {
        if (!hapiSessionId) {
            throw new Error(
                'cannot self-resolve session: $HAPI_SESSION_ID is not set. '
                + 'Run inside the target HAPI-wrapped session (self-target). '
                + 'An explicit session prefix is only accepted when it matches the current $HAPI_SESSION_ID.'
            )
        }
        const session = await fetchSessionDetail(hapiSessionId, headers)
        if (!session) {
            throw new Error(`GET /api/sessions/${hapiSessionId} failed (HAPI_SESSION_ID set but hub has no such row)`)
        }
        return session
    }

    const looksFull = /^[0-9a-f-]{36}$/i.test(sessionArg)
    if (looksFull) {
        const session = await fetchSessionDetail(sessionArg, headers)
        if (session) return session
    }

    // Accepted self-prefix of $HAPI_SESSION_ID → detail GET only (no list scan).
    if (hapiSessionId && hapiSessionId.startsWith(sessionArg)) {
        const session = await fetchSessionDetail(hapiSessionId, headers)
        if (!session) {
            throw new Error(`GET /api/sessions/${hapiSessionId} failed (accepted self prefix but hub has no such row)`)
        }
        return session
    }

    const listRes = await fetch(`${configuration.apiUrl}/api/sessions?limit=500`, { headers })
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
    return await fetchSessionDetail(id, headers) ?? listed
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

    await initializeToken()
    const headers = await authHeaders()
    const session = await resolveSession(parsed.sessionArg, headers)
    const metadata = session.metadata && typeof session.metadata === 'object'
        ? session.metadata as Record<string, unknown>
        : {}
    // Prefer the session-owned durable listener; hapiMcpUrl can go stale after a
    // remote→local handoff closes HappyServer while leaving metadata behind.
    const paintBase = typeof metadata.hapiDisplayLinksUrl === 'string' && metadata.hapiDisplayLinksUrl.trim()
        ? metadata.hapiDisplayLinksUrl.trim()
        : (typeof metadata.hapiMcpUrl === 'string' && metadata.hapiMcpUrl.trim()
            ? metadata.hapiMcpUrl.trim()
            : null)
    if (!paintBase) {
        throw new Error('session has no hapiDisplayLinksUrl/hapiMcpUrl metadata (restart session CLI)')
    }
    const paintOrigin = assertDisplayLinksPaintBase(paintBase)

    const sessionId = typeof session.id === 'string' ? session.id : 'unknown'
    let localToken: string
    try {
        localToken = ensureDisplayLinksToken(sessionId)
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`session display-links credential unavailable (${detail})`)
    }
    const localUrl = new URL(DISPLAY_LINKS_LOCAL_PATH, paintOrigin).toString()
    console.error(`hapi display-links: session=${sessionId} local=${localUrl}`)

    const res = await fetch(localUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
            'Content-Type': 'application/json',
            [DISPLAY_LINKS_TOKEN_HEADER]: localToken,
        },
        body: JSON.stringify({
            urls: toolArgs.urls,
            sessionId,
        }),
    })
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
