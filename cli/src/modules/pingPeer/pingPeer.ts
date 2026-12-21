/**
 * Opt-in resume (wake) + wait-active + POST /api/sessions/:id/messages,
 * plus read-only inspectPeer (GET session + messages, never resume)
 * and setPeerPermissionMode (POST /api/sessions/:id/permission-mode).
 *
 * Shared by `hapi ping-peer` / `hapi inspect-peer` / `hapi search-peers` /
 * `hapi set-mode` and MCP `ping_peer` / `inspect_peer` / `list_peers` /
 * `search_peers`. Uses the same hub JWT flow as the web app
 * (`POST /api/auth` with CLI_API_TOKEN), scoped to the token's namespace.
 * Callers must not invent parallel auth or arbitrary hosts.
 */

import { randomUUID } from 'node:crypto'
import axios, { type AxiosInstance } from 'axios'
import {
    extractAssistantPlainText,
    getPermissionModesForFlavor,
    isMachineScopedNativeIdField,
    isObject,
    isSameNativeIdDedupIdentity,
    isSteeringSupportedForSession,
    hasActiveSteeringTurn,
    HAPI_PEER_DELIVERY_HEADER,
    HAPI_PEER_DELIVERY_HEADER_VALUE,
    FOLLOW_SESSION_REDIRECTS_HEADER,
    type MessageDeliveryMode,
    type NativeIdDedupIdentity,
} from '@hapi/protocol'
import { isSessionId } from '@hapi/protocol/apiTypes'
import { normalizeSessionIdPrefix } from '@hapi/protocol/sessionCitation'
import { configuration } from '@/configuration'
import { isPeerToolsDisabled } from '@/modules/common/peerTools'
import { normalizeDisplayedPeerTitle, stripTerminalControls } from '@hapi/protocol/peerDisplayTitle'
import { terminalText } from '@/modules/sessionJob/formatJobLine'
import { getAuthToken } from '@/api/auth'
import { buildHubRequestHeaders } from '@/api/hubExtraHeaders'
import { PeerDeliveryModeSchema, type PeerDeliveryMode } from './deliveryMode'

export type PingPeerErrorCode =
    | 'bad_args'
    | 'disabled'
    | 'auth_failed'
    | 'not_found'
    | 'ambiguous'
    | 'inactive'
    | 'resume_failed'
    | 'timeout'
    | 'send_failed'
    | 'apply_failed'

export class PingPeerError extends Error {
    readonly code: PingPeerErrorCode

    constructor(code: PingPeerErrorCode, message: string) {
        super(message)
        this.name = 'PingPeerError'
        this.code = code
    }
}

/**
 * Defense-in-depth gate for HAPI_DISABLE_PEER_TOOLS: the MCP server and CLI
 * surface refuse earlier, but any other caller (stale --tools bridge, shell
 * `hapi ping-peer` from a wrapped agent) lands here and fails loudly.
 */
function assertPeerToolsEnabled(): void {
    if (isPeerToolsDisabled()) {
        throw new PingPeerError(
            'disabled',
            'peer session tools are disabled on this machine (HAPI_DISABLE_PEER_TOOLS is set)'
        )
    }
}

export type PingPeerSessionSummary = {
    id: string
    active: boolean
    thinking?: boolean
    agentState?: { steeringActive?: boolean; controlledByUser?: boolean } | null
    updatedAt?: number
    metadata?: {
        name?: string
        flavor?: string | null
        path?: string | null
        machineId?: string | null
        agentSessionId?: string
        nativeIdDedup?: NativeIdDedupIdentity
        lifecycleState?: string | null
        supersededBySessionId?: string
        piSessionId?: string
        agentSessionId?: string
        cursorSessionId?: string | null
        cursorSessionProtocol?: 'acp' | 'stream-json' | null
        summary?: { text?: string } | null
        promptTitle?: string
        capabilities?: { concurrentClients?: boolean } | null
    } | null
}

export type PingPeerOptions = {
    sessionIdPrefix?: string
    /** When set, skip list+prefix resolve and load this session directly. */
    sessionId?: string
    message: string
    deliveryMode?: PeerDeliveryMode
    /**
     * Resume an inactive target before sending. Default false: inactive
     * targets are refused so stale/unrelated peers are not relaunched.
     */
    wake?: boolean
    /**
     * Calling session id (MCP / HAPI_SESSION_ID). When set, uses
     * `POST /cli/sessions/:source/peer-messages` for a soft nametag chip/From
     * line (#1203). Same namespace-token trust as other CLI session routes —
     * not a proof. Bare `hapi ping-peer` omits this → unattributed peer rows.
     */
    authenticatedSourceSessionId?: string
    waitActiveSecs?: number
    /**
     * Fresh spawn: poll until active instead of POST /resume on the first
     * inactive snapshot. Machine spawn can return before the hub row is
     * active; resume would launch a second child (no existingSessionId on
     * the original spawn, so runner dedupe does not coalesce).
     */
    waitForInitialActive?: boolean
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    onProgress?: (message: string) => void
}

export type PingPeerResult = {
    sessionId: string
    name: string
    resumed: boolean
    delivery: 'accepted' | 'steered' | 'invoked'
    /**
     * Auto only: why an `accepted` receipt did not steer. Distinguishes a steer
     * that was never attempted from one the hub rejected or that stayed
     * unconfirmed. The accepted message itself is never resent.
     */
    steerNote?: string
    /**
     * Known client submit identity for the peer row (`ping-peer-` prefix).
     * The recipient runtime's consumption ACK is the only delivery proof;
     * HTTP success below means hub-accepted, which may race that ACK.
     */
    localId: string
    flavor?: string | null
}

/**
 * localId prefix for peer submissions. The recipient hub exempts these rows
 * from the session-end synthetic sweep, preserving unconsumed peer messages
 * for replay and keeping invocation timestamps tied to consumption ACKs.
 */
export const PEER_MESSAGE_LOCAL_ID_PREFIX = 'ping-peer-'

export function createPeerMessageLocalId(): string {
    return `${PEER_MESSAGE_LOCAL_ID_PREFIX}${randomUUID()}`
}

export type ListPeerSessionsOptions = {
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    limit?: number
    /** Hub sort before limit truncation. Peer discovery defaults to newest updatedAt. */
    order?: 'updatedAt'
    /** Include inactive sessions (default false: hub filters to active before limit). */
    includeInactive?: boolean
}

export type SearchPeerSessionsOptions = {
    query: string
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    /** Max matches to return (default 30, hub max 500 with client pad). */
    limit?: number
}

/** Peer list row: hub session summary plus the resolved machine label. */
export type PeerSessionListEntry = PingPeerSessionSummary & {
    machineLabel?: string
}

const DEFAULT_WAIT_ACTIVE_SECS = 60
const POLL_ACTIVE_MS = 2_000
const POLL_PI_READY_MS = 1_000

function defaultSleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

const AUTH_RECOVERY_HINT =
    'On a remote runner, set HAPI_API_URL to the runner hub, and set CLI_API_TOKEN ' +
    'or run `hapi auth login` to save the token. Inside a HAPI session prefer MCP ' +
    '`list_peers` / `search_peers` / `ping_peer` / `inspect_peer`, which use the session CLI credentials.'

export function resolveApiUrl(apiUrl?: string): string {
    const raw = (apiUrl ?? configuration.apiUrl).trim().replace(/\/+$/, '')
    if (!raw) {
        throw new PingPeerError(
            'bad_args',
            `HAPI API URL is empty. ${AUTH_RECOVERY_HINT}`
        )
    }
    // Peer messaging only targets the configured hub - never accept host overrides
    // from MCP tool args (security: same hub/token/namespace only).
    return raw
}

export function resolveAccessToken(accessToken?: string): string {
    let token = ''
    try {
        token = (accessToken ?? getAuthToken()).trim()
    } catch {
        token = (accessToken ?? '').trim()
    }
    if (!token) {
        throw new PingPeerError(
            'bad_args',
            `CLI_API_TOKEN is required (run \`hapi auth login\`). ${AUTH_RECOVERY_HINT}`
        )
    }
    return token
}

function authFailedMessage(apiUrl: string, detail: string): string {
    return `failed to exchange access token for JWT (${detail}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
}

export async function exchangeJwt(
    apiUrl: string,
    accessToken: string,
    http: AxiosInstance
): Promise<string> {
    try {
        const response = await http.post(
            `${apiUrl}/api/auth`,
            { accessToken },
            {
                headers: buildHubRequestHeaders({ 'Content-Type': 'application/json' }),
                timeout: 10_000,
                validateStatus: () => true
            }
        )
        const token = typeof response.data?.token === 'string' ? response.data.token : ''
        if (response.status < 200 || response.status >= 300 || !token) {
            const detail = typeof response.data?.error === 'string'
                ? response.data.error
                : `HTTP ${response.status}`
            throw new PingPeerError('auth_failed', authFailedMessage(apiUrl, detail))
        }
        return token
    } catch (error) {
        if (error instanceof PingPeerError) {
            throw error
        }
        throw new PingPeerError(
            'auth_failed',
            authFailedMessage(apiUrl, error instanceof Error ? error.message : String(error))
        )
    }
}

export function authHeaders(jwt: string): Record<string, string> {
    return buildHubRequestHeaders({
        Authorization: `Bearer ${jwt}`,
        'Content-Type': 'application/json'
    })
}

function readAgentSessionId(session: PingPeerSessionSummary): string {
    const raw = session.metadata?.agentSessionId
    return typeof raw === 'string' ? raw.trim() : ''
}

function readNativeIdDedup(session: PingPeerSessionSummary): NativeIdDedupIdentity | null {
    return session.metadata?.nativeIdDedup ?? null
}

/** True only when hub-grade identity is present and identical across rows. */
function agentMatchesShareIdentity(matches: PingPeerSessionSummary[]): boolean {
    if (matches.length <= 1) return true
    const identities = matches.map(readNativeIdDedup)
    if (identities.some((identity) => identity === null)) {
        return false
    }
    const first = identities[0]!
    // Machine-scoped fields without a machine cannot prove sameness.
    if (isMachineScopedNativeIdField(first.field) && !first.machineId) {
        return false
    }
    return identities.every((identity) => isSameNativeIdDedupIdentity(first, identity))
}

function formatPeerResolveHint(session: PingPeerSessionSummary): string {
    const name = session.metadata?.name?.trim() || resolvePeerSessionLabel(session)
    const agentSessionId = readAgentSessionId(session)
    const hubShort = session.id.slice(0, 8)
    const agentPart = agentSessionId
        ? ` agentSessionId=${agentSessionId.length > 12 ? `${agentSessionId.slice(0, 12)}…` : agentSessionId}`
        : ''
    const flavorPart = session.metadata?.flavor
        ? ` flavor=${session.metadata.flavor}`
        : ''
    const machinePart = session.metadata?.machineId
        ? ` machineId=${session.metadata.machineId}`
        : ''
    return `name="${name}" hubId=${hubShort}…${flavorPart}${machinePart}${agentPart}`
}

function sortPeersActiveThenUpdated(sessions: PingPeerSessionSummary[]): PingPeerSessionSummary[] {
    return [...sessions].sort((a, b) => {
        const aActive = a.active ? 0 : 1
        const bActive = b.active ? 0 : 1
        if (aActive !== bActive) {
            return aActive - bActive
        }
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
}

function throwPeerResolveNotFound(trimmed: string, sessions: PingPeerSessionSummary[]): never {
    const sample = sessions.slice(0, 3).map(formatPeerResolveHint).join('; ')
    const hint = sample ? ` Sample: ${sample}.` : ''
    throw new PingPeerError(
        'not_found',
        `no session matching '${trimmed}'. Try a longer hub id prefix or agentSessionId prefix.${hint}`
    )
}

function throwPeerResolveAmbiguous(
    trimmed: string,
    matches: PingPeerSessionSummary[],
    kind: string
): never {
    const sample = matches.slice(0, 5).map(formatPeerResolveHint).join('; ')
    throw new PingPeerError(
        'ambiguous',
        `'${trimmed}' matches ${matches.length} sessions by ${kind} (${sample}${matches.length > 5 ? '; …' : ''}); use a longer prefix`
    )
}

function pickAgentSessionMatch(
    matches: PingPeerSessionSummary[],
    trimmed: string,
    kind: string
): PingPeerSessionSummary {
    if (matches.length === 0) {
        throw new PingPeerError('not_found', `no session matching '${trimmed}'`)
    }
    if (matches.length === 1) {
        return matches[0]!
    }
    if (!agentMatchesShareIdentity(matches)) {
        throwPeerResolveAmbiguous(trimmed, matches, kind)
    }
    const sorted = sortPeersActiveThenUpdated(matches)
    const top = sorted[0]!
    const tied = sorted.filter(
        (session) =>
            session.active === top.active
            && (session.updatedAt ?? 0) === (top.updatedAt ?? 0)
    )
    if (tied.length > 1) {
        throwPeerResolveAmbiguous(trimmed, tied, kind)
    }
    return top
}

/**
 * Resolve a peer session by hub id prefix or durable `metadata.agentSessionId`.
 * Hub ids are ephemeral; agentSessionId survives hub-row churn (#1203).
 * POST/resume always use the resolved hub `id` (current row).
 */
export function resolveSessionByPrefix(
    sessions: PingPeerSessionSummary[],
    prefix: string
): PingPeerSessionSummary {
    const trimmed = prefix.trim()
    if (!trimmed) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }

    // Exact hub ids stay authoritative even when a native id also matches.
    const exactHub = sessions.filter((session) => session.id === trimmed)
    if (exactHub.length === 1) {
        return exactHub[0]!
    }

    const hubPrefixMatches = sessions.filter((session) => session.id.startsWith(trimmed))
    if (hubPrefixMatches.length > 1) {
        throwPeerResolveAmbiguous(trimmed, hubPrefixMatches, 'hub id prefix')
    }

    const needleLower = trimmed.toLowerCase()
    const agentExact = sessions.filter(
        (session) => readAgentSessionId(session).toLowerCase() === needleLower
    )
    const agentPrefixMatches = agentExact.length > 0
        ? []
        : sessions.filter((session) =>
            readAgentSessionId(session).toLowerCase().startsWith(needleLower)
        )
    const agentMatches = agentExact.length > 0 ? agentExact : agentPrefixMatches
    const agentKind = agentExact.length > 0 ? 'agentSessionId' : 'agentSessionId prefix'

    if (hubPrefixMatches.length === 1) {
        const hub = hubPrefixMatches[0]!
        const foreignNative = agentMatches.filter((session) => session.id !== hub.id)
        if (foreignNative.length > 0) {
            throwPeerResolveAmbiguous(
                trimmed,
                [hub, ...foreignNative],
                'hub id prefix vs agentSessionId'
            )
        }
        return hub
    }

    if (agentMatches.length > 0) {
        return pickAgentSessionMatch(agentMatches, trimmed, agentKind)
    }

    throwPeerResolveNotFound(trimmed, sessions)
}

/** set-mode only: exact hub id or unique hub prefix — never successor / native lookup. */
export function resolveSessionByHubIdOrPrefix(
    sessions: PingPeerSessionSummary[],
    prefix: string
): PingPeerSessionSummary {
    const trimmed = prefix.trim()
    if (!trimmed) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }
    const exactHub = sessions.filter((session) => session.id === trimmed)
    if (exactHub.length === 1) {
        return exactHub[0]!
    }
    const hubPrefixMatches = sessions.filter((session) => session.id.startsWith(trimmed))
    if (hubPrefixMatches.length === 1) {
        return hubPrefixMatches[0]!
    }
    if (hubPrefixMatches.length > 1) {
        throwPeerResolveAmbiguous(trimmed, hubPrefixMatches, 'hub id prefix')
    }
    throw new PingPeerError(
        'not_found',
        `no hub session matching '${trimmed}'. set-mode targets the requested hub row only — use a hub id or unique hub prefix.`
    )
}

function buildPeerSessionNotFoundError(prefix: string): PingPeerError {
    return new PingPeerError(
        'not_found',
        `no session matching '${prefix}'. The id may have been merged or superseded — try list_peers for the current id.`
    )
}

async function followSupersessionChain(
    session: PingPeerSessionSummary,
    sessions: PingPeerSessionSummary[],
    fetchSession?: (sessionId: string) => Promise<PingPeerSessionSummary | null>
): Promise<PingPeerSessionSummary> {
    let current = session
    const seen = new Set<string>()
    while (true) {
        if (seen.has(current.id)) {
            throw new PingPeerError(
                'not_found',
                `supersession chain cycles at ${current.id.slice(0, 8)}… — try list_peers for the live id`
            )
        }
        seen.add(current.id)

        // GET /api/sessions summaries omit supersededBySessionId — hydrate metadata
        // only. Spreading the full GET would overwrite the list-row `active` flag and
        // make waitForInitialActive peers look "already active" for auto-steer. That
        // guard only holds for the SAME row: the GET can still 301 to a different,
        // hub-merged canonical row, and that row's own active/metadata are
        // authoritative — merging would leave `id` pointing at the new row while
        // `active` (and any stale `supersededBySessionId`) still describe the old one.
        if (fetchSession) {
            const hydrated = await fetchSession(current.id)
            if (hydrated) {
                current = typeof hydrated.id === 'string' && hydrated.id && hydrated.id !== current.id
                    ? hydrated
                    : {
                        ...current,
                        metadata: {
                            ...(current.metadata ?? {}),
                            ...(hydrated.metadata ?? {})
                        }
                    }
            }
        }

        const replacement = current.metadata?.supersededBySessionId?.trim()
        if (!replacement || replacement === current.id) {
            return current
        }
        const inList = sessions.find((row) => row.id === replacement)
        if (inList) {
            current = inList
            continue
        }
        if (fetchSession) {
            const fetched = await fetchSession(replacement)
            if (fetched) {
                current = fetched
                continue
            }
        }
        throw new PingPeerError(
            'not_found',
            `supersession successor ${replacement.slice(0, 8)}… is missing — try list_peers for the live id`
        )
    }
}

export type ResolvePeerSessionTargetOptions = {
    fetchSession?: (sessionId: string) => Promise<PingPeerSessionSummary | null>
}

/**
 * Resolve a peer for inspect_peer / ping_peer: hub/agentSessionId match, then
 * follow supersededBySessionId (OpenCode /clear). Titles are not identities.
 */
export async function resolvePeerSessionTarget(
    sessions: PingPeerSessionSummary[],
    prefix: string,
    options: ResolvePeerSessionTargetOptions = {}
): Promise<PingPeerSessionSummary> {
    let matched: PingPeerSessionSummary | null = null

    try {
        matched = resolveSessionByPrefix(sessions, prefix)
    } catch (error) {
        if (!(error instanceof PingPeerError)) {
            throw error
        }
        if (error.code === 'ambiguous') {
            throw error
        }
        if (error.code !== 'not_found') {
            throw error
        }
    }

    if (!matched && isSessionId(prefix) && options.fetchSession) {
        matched = await options.fetchSession(prefix)
    }

    if (!matched) {
        throw buildPeerSessionNotFoundError(prefix)
    }

    return followSupersessionChain(matched, sessions, options.fetchSession)
}


async function listSessions(
    apiUrl: string,
    jwt: string,
    http: AxiosInstance,
    options: { limit?: number; order?: 'updatedAt'; activeOnly?: boolean } = {}
): Promise<PingPeerSessionSummary[]> {
    const params: Record<string, string | number> = {}
    if (options.limit !== undefined) {
        params.limit = options.limit
    }
    if (options.order !== undefined) {
        params.order = options.order
    }
    if (options.activeOnly) {
        params.active = 'true'
    }
    const response = await http.get(
        `${apiUrl}/api/sessions`,
        {
            headers: authHeaders(jwt),
            // Omit params when unbounded so ping/inspect keep full-namespace resolution.
            ...(Object.keys(params).length > 0 ? { params } : {}),
            timeout: 15_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw new PingPeerError(
            'auth_failed',
            `failed to list sessions (${detail}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
        )
    }
    const body = response.data
    const sessions = Array.isArray(body?.sessions)
        ? body.sessions
        : Array.isArray(body)
            ? body
            : null
    if (!sessions) {
        throw new PingPeerError('auth_failed', 'failed to list sessions (unexpected response)')
    }
    return sessions as PingPeerSessionSummary[]
}

async function getSession(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    http: AxiosInstance,
    options: { followRedirects?: boolean } = {}
): Promise<PingPeerSessionSummary> {
    const followRedirects = options.followRedirects !== false
    const response = await http.get(
        `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}`,
        {
            headers: {
                ...authHeaders(jwt),
                ...(followRedirects ? { [FOLLOW_SESSION_REDIRECTS_HEADER]: '1' } : {})
            },
            timeout: 10_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300 || !response.data?.session) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw new PingPeerError('not_found', `failed to load session ${sessionId} (${detail})`)
    }
    return response.data.session as PingPeerSessionSummary
}

async function tryGetSession(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    http: AxiosInstance
): Promise<PingPeerSessionSummary | null> {
    try {
        return await getSession(apiUrl, jwt, sessionId, http)
    } catch (error) {
        if (error instanceof PingPeerError && error.code === 'not_found') {
            return null
        }
        throw error
    }
}

async function resumeSession(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    http: AxiosInstance
): Promise<void> {
    // Transport errors (e.g. the 30s timeout) carry no phase; name it and say nothing was sent.
    const response = await http.post(
        `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}/resume`,
        {},
        {
            headers: authHeaders(jwt),
            timeout: 30_000,
            validateStatus: () => true
        }
    ).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error)
        throw new PingPeerError('resume_failed', `resume request failed (${detail}); no message sent, safe to retry`)
    })
    if (response.data?.type === 'success') {
        return
    }
    const detail = typeof response.data?.message === 'string'
        ? response.data.message
        : typeof response.data?.error === 'string'
            ? response.data.error
            : typeof response.data?.code === 'string'
                ? response.data.code
                : `HTTP ${response.status}`
    throw new PingPeerError('resume_failed', `resume failed: ${detail}; no message sent`)
}

async function waitUntilActive(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    waitActiveSecs: number,
    http: AxiosInstance,
    sleep: (ms: number) => Promise<void>,
    now: () => number,
    onProgress?: (message: string) => void
): Promise<void> {
    const deadline = now() + waitActiveSecs * 1000
    onProgress?.(`waiting up to ${waitActiveSecs}s for active state...`)
    while (now() < deadline) {
        const session = await getSession(apiUrl, jwt, sessionId, http)
        if (session.active) {
            return
        }
        await sleep(POLL_ACTIVE_MS)
    }
    throw new PingPeerError(
        'timeout',
        `session did not become active within ${waitActiveSecs}s; runner may have failed to spawn; no message sent`
    )
}

async function waitForPiReady(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    waitActiveSecs: number,
    http: AxiosInstance,
    sleep: (ms: number) => Promise<void>,
    now: () => number,
    onProgress?: (message: string) => void
): Promise<void> {
    // active can precede piSessionId (tiann/hapi#1143). Instant /messages before
    // get_state settles wedges (Prompt accepted / agent_start / silence).
    onProgress?.(`flavor=pi - waiting up to ${waitActiveSecs}s for metadata.piSessionId...`)
    const deadline = now() + waitActiveSecs * 1000
    while (now() < deadline) {
        const session = await getSession(apiUrl, jwt, sessionId, http)
        const piSessionId = session.metadata?.piSessionId
        if (typeof piSessionId === 'string' && piSessionId.length > 0) {
            onProgress?.(`piSessionId=${piSessionId}`)
            return
        }
        await sleep(POLL_PI_READY_MS)
    }
    throw new PingPeerError(
        'timeout',
        `piSessionId never appeared within ${waitActiveSecs}s; refusing to send (would likely wedge - see #1143)`
    )
}

function unconfirmedSendError(localId: string, detail: string): PingPeerError {
    return new PingPeerError(
        'send_failed',
        `Send not confirmed (localId=${localId}): ${detail}. ` +
        'The message may have been accepted; inspect the target before retrying. Do not resend automatically.'
    )
}

async function sendMessage(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    message: string,
    localId: string,
    http: AxiosInstance,
    /** `default` lets the Hub apply its follow-up default; an older Hub rejects it. */
    deliveryMode: MessageDeliveryMode | 'default',
    autoSteerFallback = false,
    onProgress?: (message: string) => void
): Promise<{ delivery: PingPeerResult['delivery']; steerNote?: string }> {
    // The existing queued-message steer action accepts localId as well as id.
    // Both modes retain the peer identity so only runtime ACKs prove delivery.
    const response = await http.post(
        `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
        deliveryMode === 'default' ? { text: message, localId, deliveryMode } : { text: message, localId },
        {
            headers: {
                ...authHeaders(jwt),
                [HAPI_PEER_DELIVERY_HEADER]: HAPI_PEER_DELIVERY_HEADER_VALUE
            },
            timeout: 30_000,
            validateStatus: () => true
        }
    ).catch((error: unknown) => {
        // A transport error (timeout, reset) cannot rule out hub acceptance, in any mode.
        const detail = error instanceof Error ? error.message : String(error)
        throw unconfirmedSendError(localId, detail)
    })
    if (response.status >= 200 && response.status < 300 && response.data?.ok === true) {
        // HTTP success means hub-accepted, not proof the row is still queued:
        // the recipient runtime's consumption ACK may race this response.
        if (deliveryMode !== 'steer') return { delivery: 'accepted' }
        let hubRejection: string | null = null
        try {
            const steer = await http.post(
                `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(localId)}/steer`,
                {},
                { headers: authHeaders(jwt), timeout: 30_000, validateStatus: () => true }
            )
            if (steer.status >= 200 && steer.status < 300) {
                if (steer.data?.status === 'steered') return { delivery: 'steered' }
                // The target consumed the message before the steer request.
                // Do not claim it was inserted into the active turn.
                if (steer.data?.status === 'invoked') return { delivery: 'invoked' }
            }
            const rejection: string = typeof steer.data?.error === 'string' ? steer.data.error : `HTTP ${steer.status}`
            // Only a refusal before any native request is dispatched is definitive:
            // an HTTP 4xx, or a Hub 'failed' reply without a localId. A 'failed' reply
            // that carries a localId means the native steer was requested, and its
            // timeout or "being reconciled" outcome leaves delivery unresolved.
            const refusedBeforeDispatch = (steer.status >= 400 && steer.status < 500)
                || (steer.status >= 200 && steer.status < 300
                    && steer.data?.status === 'failed' && steer.data?.localId == null)
            if (refusedBeforeDispatch) hubRejection = rejection
            throw new Error(rejection)
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            // POST acceptance already owns one row; never resend after a failed or uncertain steer.
            // Auto keeps the queued receipt but reports why the steer did not happen.
            if (autoSteerFallback) {
                const steerNote = hubRejection !== null
                    ? `steer rejected by hub: ${detail}`
                    : `steer not confirmed; delivery unresolved: ${detail}`
                onProgress?.(hubRejection !== null
                    ? `${steerNote}; message stays queued as ${localId}`
                    : `${steerNote}; message accepted as ${localId}`)
                return { delivery: 'accepted', steerNote }
            }
            throw new PingPeerError(
                'send_failed',
                `Message accepted (localId=${localId}), but steer was not confirmed: ${detail}. ` +
                'It may remain queued or already be consumed; inspect the target before retrying. Do not resend automatically.'
            )
        }
    }
    const detail = typeof response.data?.error === 'string'
        ? response.data.error
        : typeof response.data?.code === 'string'
            ? response.data.code
            : `HTTP ${response.status}`
    if (deliveryMode === 'steer') {
        throw unconfirmedSendError(localId, detail)
    }
    throw new PingPeerError('send_failed', `send failed: ${detail}`)
}

/**
 * Attributed peer send: CLI token + path source id. Hub ignores any body
 * sourceSessionId and fills sourceName from the store. localId + deliveryMode
 * match the unattributed JWT path so steer confirmation stays available.
 */
async function sendAttributedPeerMessage(
    apiUrl: string,
    cliToken: string,
    sourceSessionId: string,
    targetSessionId: string,
    message: string,
    localId: string,
    http: AxiosInstance,
    jwt: string,
    deliveryMode: MessageDeliveryMode,
    autoSteerFallback = false,
    onProgress?: (message: string) => void
): Promise<{ delivery: PingPeerResult['delivery']; steerNote?: string }> {
    const response = await http.post(
        `${apiUrl}/cli/sessions/${encodeURIComponent(sourceSessionId)}/peer-messages`,
        // Omit deliveryMode: Pi hub-native-steers body deliveryMode=steer on
        // emit, which races the follow-up /steer confirmation (false send_failed).
        // Match unattributed JWT sends: queue row + optional /steer ACK.
        { targetSessionId, text: message, localId },
        {
            headers: buildHubRequestHeaders({
                Authorization: `Bearer ${cliToken}`,
                'Content-Type': 'application/json'
            }),
            timeout: 30_000,
            validateStatus: () => true
        }
    ).catch((error: unknown) => {
        // Transport uncertainty applies in every mode — hub may already have the row.
        const detail = error instanceof Error ? error.message : String(error)
        throw unconfirmedSendError(localId, detail)
    })
    if (response.status >= 200 && response.status < 300 && response.data?.ok === true) {
        if (deliveryMode !== 'steer') return { delivery: 'accepted' }
        let hubRejection: string | null = null
        try {
            const steer = await http.post(
                `${apiUrl}/api/sessions/${encodeURIComponent(targetSessionId)}/messages/${encodeURIComponent(localId)}/steer`,
                {},
                { headers: authHeaders(jwt), timeout: 30_000, validateStatus: () => true }
            )
            if (steer.status >= 200 && steer.status < 300) {
                if (steer.data?.status === 'steered') return { delivery: 'steered' }
                if (steer.data?.status === 'invoked') return { delivery: 'invoked' }
            }
            const rejection: string = typeof steer.data?.error === 'string' ? steer.data.error : `HTTP ${steer.status}`
            const refusedBeforeDispatch = (steer.status >= 400 && steer.status < 500)
                || (steer.status >= 200 && steer.status < 300
                    && steer.data?.status === 'failed' && steer.data?.localId == null)
            if (refusedBeforeDispatch) hubRejection = rejection
            throw new Error(rejection)
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            // Preserve the accepted receipt for auto; explicit steer stays unconfirmed.
            if (autoSteerFallback) {
                const steerNote = hubRejection !== null
                    ? `steer rejected by hub: ${detail}`
                    : `steer not confirmed; delivery unresolved: ${detail}`
                onProgress?.(hubRejection !== null
                    ? `${steerNote}; message stays queued as ${localId}`
                    : `${steerNote}; message accepted as ${localId}`)
                return { delivery: 'accepted', steerNote }
            }
            throw new PingPeerError(
                'send_failed',
                `Message accepted (localId=${localId}), but steer was not confirmed: ${detail}. ` +
                'It may remain queued or already be consumed; inspect the target before retrying. Do not resend automatically.'
            )
        }
    }
    const detail = typeof response.data?.error === 'string'
        ? response.data.error
        : typeof response.data?.code === 'string'
            ? response.data.code
            : `HTTP ${response.status}`
    if (deliveryMode === 'steer') {
        throw unconfirmedSendError(localId, detail)
    }
    throw new PingPeerError('send_failed', `send failed: ${detail}`)
}

/**
 * Best-effort machineId → hostname map from GET /api/machines (online
 * machines only). Labels are decoration; failures leave rows unlabeled.
 */
async function fetchMachineLabels(
    apiUrl: string,
    jwt: string,
    http: AxiosInstance
): Promise<Map<string, string>> {
    const labels = new Map<string, string>()
    try {
        const response = await http.get(`${apiUrl}/api/machines`, {
            headers: authHeaders(jwt),
            timeout: 10_000,
            validateStatus: () => true
        })
        if (response.status < 200 || response.status >= 300) {
            return labels
        }
        const machines = Array.isArray(response.data?.machines) ? response.data.machines : []
        for (const machine of machines) {
            if (!isObject(machine) || typeof machine.id !== 'string') continue
            const metadata = isObject(machine.metadata) ? machine.metadata : null
            const label = typeof metadata?.displayName === 'string' && metadata.displayName.trim()
                ? metadata.displayName.trim()
                : typeof metadata?.host === 'string' && metadata.host.trim()
                    ? metadata.host.trim()
                    : null
            if (label) {
                labels.set(machine.id, label)
            }
        }
    } catch {
        // Unlabeled rows still carry the machine id prefix.
    }
    return labels
}

function resolveMachineLabel(machineId: string | null | undefined, labels: Map<string, string>): string | undefined {
    if (!machineId) return undefined
    return labels.get(machineId) ?? machineId.slice(0, 8)
}

export async function listPeerSessions(
    options: ListPeerSessionsOptions = {}
): Promise<PeerSessionListEntry[]> {
    assertPeerToolsEnabled()
    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    const jwt = await exchangeJwt(apiUrl, accessToken, http)
    const [sessions, machineLabels] = await Promise.all([
        listSessions(apiUrl, jwt, http, {
            limit: options.limit ?? 200,
            order: options.order ?? 'updatedAt',
            activeOnly: !options.includeInactive
        }),
        fetchMachineLabels(apiUrl, jwt, http)
    ])
    return sessions.map((session) => ({
        ...session,
        machineLabel: resolveMachineLabel(session.metadata?.machineId, machineLabels)
    }))
}

/**
 * Keyword search across the hub namespace (name / summary.text / path /
 * agentSessionId / id). Not recency-bounded — finds quiet sessions that fall
 * out of `list_peers`.
 */
export async function searchPeerSessions(
    options: SearchPeerSessionsOptions
): Promise<PingPeerSessionSummary[]> {
    assertPeerToolsEnabled()
    const query = options.query.trim()
    if (!query) {
        throw new PingPeerError('bad_args', 'search query is required')
    }
    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    const jwt = await exchangeJwt(apiUrl, accessToken, http)

    const limit = options.limit ?? 30
    // POST JSON so the query stays out of hub access logs (Hono logs URL+query).
    const response = await http.post(
        `${apiUrl}/api/sessions/search`,
        { q: query, limit },
        {
            headers: {
                ...authHeaders(jwt),
                'Content-Type': 'application/json'
            },
            timeout: 15_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        if (response.status === 401 || response.status === 403) {
            throw new PingPeerError(
                'auth_failed',
                `failed to search sessions (${detail}). Hub URL: ${apiUrl}. ${AUTH_RECOVERY_HINT}`
            )
        }
        if (response.status === 503) {
            throw new PingPeerError(
                'send_failed',
                `hub unavailable while searching sessions (${detail}). Hub URL: ${apiUrl}`
            )
        }
        if (response.status === 404) {
            throw new PingPeerError(
                'not_found',
                `session search endpoint missing (${detail}). Hub URL: ${apiUrl} may be an older hub without POST /api/sessions/search`
            )
        }
        throw new PingPeerError(
            'send_failed',
            `failed to search sessions (${detail}). Hub URL: ${apiUrl}`
        )
    }
    const body = response.data
    const sessions = Array.isArray(body?.sessions)
        ? body.sessions
        : Array.isArray(body)
            ? body
            : null
    if (!sessions) {
        throw new PingPeerError('auth_failed', 'failed to search sessions (unexpected response)')
    }
    return sessions as PingPeerSessionSummary[]
}

export type FormatPeerSessionsListOptions = {
    /** Max rows to print (default 30). */
    maxRows?: number
    /**
     * Omit this session id (the caller) from the shortlist. When the caller
     * row is present, peers on its machine / cwd are marked for conflict triage.
     */
    excludeSessionId?: string
    /** The list was fetched with inactive sessions included. */
    includeInactive?: boolean
    /**
     * When the fetch was intentionally bounded, signal overflow without claiming
     * an exact omitted count from the sample.
     */
    hasMore?: boolean
    /** Keep input order (search rank) instead of sorting by updatedAt. */
    preserveOrder?: boolean
    /** Override empty-list copy (e.g. search miss). */
    emptyMessage?: string
    /**
     * Compact MCP/CLI layout for large result pages (search_peers up to 100).
     * One legend line + `id a|i flavor title` rows (full UUID; no key=value noise).
     * `a` = active, `i` = inactive (same meaning as list_peers; not "idle").
     */
    dense?: boolean
}

const MAX_PEER_LABEL_CHARS = 255
/** Dense search rows: keep titles short so 100 hits stay cheap in model context. */
const MAX_DENSE_PEER_LABEL_CHARS = 72

/**
 * Truncate to at most `maxUtf16Units` UTF-16 code units without splitting a
 * surrogate pair (JS `.slice` is unit-based and can leave a lone high surrogate).
 */
function truncateUtf16Safe(text: string, maxUtf16Units: number): string {
    if (maxUtf16Units <= 0 || !text) {
        return ''
    }
    if (text.length <= maxUtf16Units) {
        return text
    }
    let units = 0
    let end = 0
    for (const ch of text) {
        const chUnits = ch.length
        if (units + chUnits > maxUtf16Units) {
            break
        }
        units += chUnits
        end += chUnits
    }
    return text.slice(0, end)
}

/**
 * Hub fetch size for peer discovery: enough rows for the requested page, plus
 * padding for caller exclusion and an overflow probe. Caps at hub max (500).
 */
export function peerListFetchLimit(requestedLimit: number, options?: { excludeCaller?: boolean }): number {
    const limit = Math.max(1, Math.floor(requestedLimit))
    const pad = options?.excludeCaller ? 2 : 1
    return Math.min(500, limit + pad)
}

/**
 * Web-parity title for peer shortlists: name → summary.text → promptTitle →
 * basename(path) → id prefix (same cascade as getSessionTitle).
 * Collapses whitespace so agent-readable rows stay one line each.
 */
export function resolvePeerSessionLabel(
    session: PingPeerSessionSummary,
    options?: { maxChars?: number }
): string {
    const maxChars = options?.maxChars ?? MAX_PEER_LABEL_CHARS
    const meta = session.metadata
    const pathLabel = meta?.path?.split(/[\\/]/).filter(Boolean).pop()?.trim()
    const raw = meta?.name?.trim()
        || meta?.summary?.text?.trim()
        || meta?.promptTitle?.trim()
        || pathLabel
        || session.id.slice(0, 8)
    // Same normalize as hub sessionSearchMatch so displayed phrases stay findable.
    const collapsed = normalizeDisplayedPeerTitle(raw)
    if (!collapsed) {
        return session.id.slice(0, 8)
    }
    return truncateUtf16Safe(collapsed, maxChars)
}

/**
 * Empty-result copy for search-peers / search_peers. Hub still gets the raw
 * query; only the echoed display string is sanitized so VT/C0 cannot hit stdout
 * or MCP tool results when nothing matched.
 */
export function formatSearchPeersEmptyMessage(query: string): string {
    const safe = normalizeDisplayedPeerTitle(query)
    if (!safe) {
        return 'No peer sessions matched the query.'
    }
    return `No peer sessions matched query '${safe}'.`
}

/**
 * Peer list/search stdout + MCP text leave through formatPeerSessionsList.
 * Strip VT/C0 per line at that boundary so a future emptyMessage / field path
 * cannot echo raw controls even if a caller forgets the helper. Broader
 * peer-tool surfaces: tiann/hapi#2835.
 */
function sanitizePeerDiscoveryOutput(text: string): string {
    return text
        .split('\n')
        // trimEnd: C0 scrub turns leftover BEL into trailing spaces (Node stripVT
        // variance vs Bun); do not collapse interior spaces in paths/titles.
        .map((line) => stripTerminalControls(line).trimEnd())
        .join('\n')
}

const PEER_LIST_FOOTER =
    'Directory, not a recipient list: message only peers tied to your task; ' +
    'inspect_peer an unfamiliar peer before messaging it, and never broadcast.'

/**
 * Human/agent-readable shortlist for MCP `list_peers` / `search_peers`
 * and `hapi ping-peer --list` / `hapi search-peers`.
 * Newest `updatedAt` first for list; search results keep hub rank order.
 * Use `dense: true` for search_peers so large pages stay cheap in MCP context.
 */
export function formatPeerSessionsList(
    sessions: PeerSessionListEntry[],
    options: FormatPeerSessionsListOptions = {}
): string {
    const maxRows = options.maxRows ?? 30
    const dense = options.dense === true
    const excludeId = options.excludeSessionId?.trim() ?? ''
    const caller = excludeId ? sessions.find((session) => session.id === excludeId) : undefined
    const filtered = excludeId
        ? sessions.filter((session) => session.id !== excludeId)
        : sessions
    if (filtered.length === 0) {
        if (options.emptyMessage) {
            return sanitizePeerDiscoveryOutput(options.emptyMessage)
        }
        return sanitizePeerDiscoveryOutput(
            options.includeInactive
                ? 'No peer sessions found on this hub/namespace.'
                : 'No active peer sessions found on this hub/namespace.'
        )
    }
    const ordered = options.preserveOrder
        ? filtered
        : [...filtered].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    const page = ordered.slice(0, Math.max(1, maxRows))
    if (dense) {
        // a/i mirrors list_peers active vs inactive — not busy/idle (thinking).
        // Titles/flavors can carry prompt-derived text; strip VT/C0 before stdout.
        const rows = [
            '# id a=active|i=inactive flavor title',
            ...page.map((session) => {
                const flavor = terminalText((session.metadata?.flavor ?? '?').replace(/\s+/g, ''))
                const name = resolvePeerSessionLabel(session, { maxChars: MAX_DENSE_PEER_LABEL_CHARS })
                const active = session.active ? 'a' : 'i'
                return `${session.id} ${active} ${flavor} ${name}`
            })
        ]
        const omitted = ordered.length - page.length
        if (options.hasMore) {
            rows.push('…+')
        } else if (omitted > 0) {
            rows.push(`…+${omitted}`)
        }
        return sanitizePeerDiscoveryOutput(rows.join('\n'))
    }
    const callerMachineId = caller?.metadata?.machineId ?? null
    const callerPath = caller?.metadata?.path ?? null
    const rows = page.map((session) => {
        const meta = session.metadata
        const flavor = meta?.flavor ?? '?'
        const name = resolvePeerSessionLabel(session)
        const state = session.active ? (session.thinking ? 'busy' : 'idle') : 'inactive'
        const sameMachine = Boolean(callerMachineId) && meta?.machineId === callerMachineId
        const machine = session.machineLabel ?? meta?.machineId?.slice(0, 8) ?? '?'
        const sameCwd = sameMachine && Boolean(callerPath) && meta?.path === callerPath
        const marks = [sameMachine ? 'same-machine' : null, sameCwd ? 'same-cwd' : null].filter(Boolean)
        return `  ${session.id}  ${state}  flavor=${flavor}  machine=${machine}  cwd=${meta?.path ?? '?'}`
            + `${marks.length > 0 ? `  [${marks.join(', ')}]` : ''}  ${name}`
    })
    const omitted = ordered.length - page.length
    if (options.hasMore) {
        rows.push('  … more sessions available (narrow with inspect_peer / ping_peer by id)')
    } else if (omitted > 0) {
        rows.push(`  … ${omitted} more (narrow with inspect_peer / ping_peer by id)`)
    }
    rows.push(PEER_LIST_FOOTER)
    return sanitizePeerDiscoveryOutput(rows.join('\n'))
}

type SteeringIneligibility = 'inactive' | 'unsupported' | 'local' | 'idle'

function getSteeringIneligibility(session: PingPeerSessionSummary): SteeringIneligibility | null {
    if (!session.active) return 'inactive'
    if (!isSteeringSupportedForSession(session.metadata)) return 'unsupported'
    if (session.agentState?.controlledByUser && !session.metadata?.capabilities?.concurrentClients) return 'local'
    if (!hasActiveSteeringTurn(session)) return 'idle'
    return null
}

// Explicit steer refuses before sending, so these texts say no message was sent.
const EXPLICIT_STEER_REFUSAL: Record<SteeringIneligibility, string> = {
    inactive: 'Steering requires an active turn; target is inactive, no message sent. Use queue with wake to resume it',
    unsupported: 'Steering is only supported for Claude, Pi, Codex, OpenCode, Antigravity, and Cursor ACP sessions; no message sent',
    local: 'Steering is only available for remote sessions; no message sent',
    idle: 'Steering requires an active turn; target is idle, no message sent. Use queue to start a turn'
}

// Auto has already accepted the message, so its notes must not claim otherwise.
const AUTO_NOT_ATTEMPTED: Record<SteeringIneligibility, string> = {
    inactive: 'target is inactive',
    unsupported: 'target does not support steering',
    local: 'target is controlled locally',
    idle: 'target is idle'
}

function getSteeringUnavailableReason(session: PingPeerSessionSummary): string | null {
    const ineligibility = getSteeringIneligibility(session)
    return ineligibility === null ? null : EXPLICIT_STEER_REFUSAL[ineligibility]
}

export async function pingPeer(options: PingPeerOptions): Promise<PingPeerResult> {
    assertPeerToolsEnabled()
    const knownSessionId = (options.sessionId ?? '').trim()
    const prefix = knownSessionId ? '' : normalizeSessionIdPrefix(options.sessionIdPrefix ?? '')
    const message = options.message ?? ''
    if (!knownSessionId && !prefix) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }
    if (!message) {
        throw new PingPeerError('bad_args', 'message is required')
    }
    const parsedDeliveryMode = PeerDeliveryModeSchema.safeParse(options.deliveryMode ?? 'auto')
    if (!parsedDeliveryMode.success) {
        throw new PingPeerError('bad_args', 'deliveryMode must be auto, queue or steer')
    }
    const requestedDeliveryMode = parsedDeliveryMode.data

    const waitActiveSecs = options.waitActiveSecs ?? DEFAULT_WAIT_ACTIVE_SECS
    if (!Number.isFinite(waitActiveSecs) || waitActiveSecs <= 0) {
        throw new PingPeerError('bad_args', 'waitActiveSecs must be a positive number')
    }

    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    const sleep = options.sleep ?? defaultSleep
    const now = options.now ?? Date.now
    const onProgress = options.onProgress

    const jwt = await exchangeJwt(apiUrl, accessToken, http)
    const fetchSession = (sessionId: string) => tryGetSession(apiUrl, jwt, sessionId, http)
    let matched: PingPeerSessionSummary
    if (knownSessionId) {
        matched = await followSupersessionChain(
            await getSession(apiUrl, jwt, knownSessionId, http),
            [],
            fetchSession
        )
    } else {
        matched = await resolvePeerSessionTarget(
            await listSessions(apiUrl, jwt, http),
            prefix,
            { fetchSession }
        )
    }
    const name = resolvePeerSessionLabel(matched)
    onProgress?.(`resolved ${matched.id}  active=${matched.active}  name="${name}"`)

    let resumed = false
    const ensureActive = async (progressMessage: string): Promise<PingPeerSessionSummary> => {
        const session = await getSession(apiUrl, jwt, matched.id, http)
        if (session.active) {
            return session
        }
        if (requestedDeliveryMode === 'steer') {
            throw new PingPeerError('bad_args', 'Steering requires an active turn; target is inactive, no message sent. Use queue with wake to resume it')
        }
        if (!options.wake) {
            throw new PingPeerError(
                'inactive',
                `target ${matched.id} is inactive; no message sent. `
                + 'Do not wake peers for FYI, status, or done notes. '
                + 'Pass wake=true (CLI: --wake) only when the user asked or the handed-off work requires this peer to act.'
            )
        }
        onProgress?.(progressMessage)
        await resumeSession(apiUrl, jwt, matched.id, http)
        resumed = true
        await waitUntilActive(apiUrl, jwt, matched.id, waitActiveSecs, http, sleep, now, onProgress)
        onProgress?.('session active')
        return getSession(apiUrl, jwt, matched.id, http)
    }

    // Prefer the list snapshot for the first resume decision, then re-check before
    // send so a flip to inactive between list and POST cannot 409 (#1195).
    if (!matched.active) {
        if (options.waitForInitialActive) {
            onProgress?.('waiting for newly spawned session to become active...')
            await waitUntilActive(apiUrl, jwt, matched.id, waitActiveSecs, http, sleep, now, onProgress)
            onProgress?.('session active')
        } else {
            await ensureActive('requesting resume...')
        }
    }

    let live = await ensureActive('session went inactive before send; requesting resume...')
    if (live.metadata?.flavor === 'pi') {
        await waitForPiReady(apiUrl, jwt, matched.id, waitActiveSecs, http, sleep, now, onProgress)
        const beforePiResume = resumed
        live = await ensureActive('session went inactive before send; requesting resume...')
        if (resumed && !beforePiResume && live.metadata?.flavor === 'pi') {
            // Fresh agent after mid-wait resume: wait for piSessionId again (#1143).
            await waitForPiReady(apiUrl, jwt, matched.id, waitActiveSecs, http, sleep, now, onProgress)
            live = await ensureActive('session went inactive before send; requesting resume...')
        }
    }

    // Share supported-provider turn policy. Explicitly awakened/new peers queue
    // their message rather than opportunistically steering the resumed turn.
    const steeringError = getSteeringUnavailableReason(live)
    const ineligibility = getSteeringIneligibility(live)
    const deliveryMode: MessageDeliveryMode = requestedDeliveryMode === 'auto'
        ? (matched.active && !resumed && steeringError === null ? 'steer' : 'queue')
        : requestedDeliveryMode
    if (deliveryMode === 'steer' && steeringError !== null) {
        throw new PingPeerError('bad_args', steeringError)
    }

    const sourceId = options.authenticatedSourceSessionId?.trim() ?? ''
    const attributed = Boolean(sourceId && isSessionId(sourceId))
    const attributionTag = attributed ? ', attributed' : ', unattributed'
    onProgress?.(
        `sending message (${message.length} chars, ${deliveryMode}${requestedDeliveryMode === 'auto' ? ' via auto' : ''}${attributionTag})...`
    )
    const localId = createPeerMessageLocalId()
    const sent = attributed
        ? await sendAttributedPeerMessage(
            apiUrl,
            accessToken,
            sourceId,
            matched.id,
            message,
            localId,
            http,
            jwt,
            deliveryMode,
            requestedDeliveryMode === 'auto',
            onProgress
        )
        : await sendMessage(apiUrl, jwt, matched.id, message, localId, http, deliveryMode, requestedDeliveryMode === 'auto', onProgress)
    // Auto queued without trying: say why, so a caller can tell it from a steer that failed.
    const steerNote = sent.steerNote ?? (requestedDeliveryMode === 'auto' && deliveryMode === 'queue'
        ? `steer not attempted: ${resumed ? 'target was just resumed' : !matched.active ? 'target was not active' : ineligibility ? AUTO_NOT_ATTEMPTED[ineligibility] : 'steering unavailable'}`
        : undefined)
    if (steerNote && sent.steerNote === undefined) onProgress?.(`${steerNote}; message queued`)

    return {
        sessionId: matched.id,
        name,
        resumed,
        localId,
        delivery: sent.delivery,
        flavor: live.metadata?.flavor ?? null,
        ...(steerNote ? { steerNote } : {})
    }
}

export function exitCodeForPingPeerError(error: PingPeerError): number {
    switch (error.code) {
        case 'bad_args':
        case 'disabled':
        case 'auth_failed':
        case 'not_found':
        case 'ambiguous':
            return 2
        case 'resume_failed':
            return 3
        case 'inactive':
            return 5
        case 'timeout':
        case 'send_failed':
        case 'apply_failed':
            return 4
        default:
            return 1
    }
}

// ── inspect_peer (read twin; no resume) ─────────────────────────────────────

export type InspectPeerOptions = {
    sessionIdPrefix: string
    /** Recent message page size (default 30, clamped 1..100). */
    messageLimit?: number
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
}

export type InspectPeerMessage = {
    id: string
    role: string
    text: string
    createdAt: number | null
    localId?: string
    seq?: number
    invokedAt?: number | null
}

export type InspectPeerResult = {
    sessionId: string
    name: string
    active: boolean
    thinking: boolean
    flavor: string | null
    path: string | null
    /** Hostname (or machine id prefix) the peer runs on. */
    machine: string | null
    lifecycleState: string | null
    updatedAt: number | null
    messages: InspectPeerMessage[]
}

const DEFAULT_INSPECT_MESSAGE_LIMIT = 30
const MAX_INSPECT_MESSAGE_LIMIT = 100
const MAX_SNIPPET_CHARS = 1_200

function clampInspectMessageLimit(raw: number | undefined): number {
    const n = raw ?? DEFAULT_INSPECT_MESSAGE_LIMIT
    if (!Number.isFinite(n)) {
        throw new PingPeerError('bad_args', 'messageLimit must be a number')
    }
    return Math.min(MAX_INSPECT_MESSAGE_LIMIT, Math.max(1, Math.floor(n)))
}

function extractUserPlainText(inner: unknown): string | null {
    if (typeof inner === 'string' && inner.trim()) return inner
    if (!isObject(inner)) return null
    if (typeof inner.text === 'string' && inner.text.trim()) return inner.text
    if (isObject(inner.content) && typeof inner.content.text === 'string' && inner.content.text.trim()) {
        return inner.content.text
    }
    return null
}

/** Best-effort text from a hub message row; skip tool-call / empty noise. */
export function extractInspectMessageSnippet(content: unknown, full = false): InspectPeerMessage | null {
    if (!isObject(content)) return null
    const role = typeof content.role === 'string' ? content.role : 'unknown'
    const inner = content.content
    let text: string | null = null
    if (role === 'user') {
        text = extractUserPlainText(inner)
    } else {
        text = extractAssistantPlainText(inner)
        if (!text) text = extractUserPlainText(inner)
    }
    if (!text?.trim()) return null
    const trimmed = full ? text.trim() : text.replace(/\s+/g, ' ').trim()
    const snippet = !full && trimmed.length > MAX_SNIPPET_CHARS
        ? `${trimmed.slice(0, MAX_SNIPPET_CHARS)}…`
        : trimmed
    return {
        id: typeof content.id === 'string' ? content.id : '',
        role,
        text: snippet,
        createdAt: null
    }
}

/** Launchers post `{ type: 'event', data: { type: 'ready' } }` when a turn ends and their queue is empty. */
function isReadyEvent(content: unknown): boolean {
    return isObject(content) && isObject(content.content) && content.content.type === 'event'
        && isObject(content.content.data) && content.content.data.type === 'ready'
}

async function fetchSessionMessages(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    limit: number,
    http: AxiosInstance,
    watch = false,
    after?: { at: number; seq: number }
): Promise<{ messages: InspectPeerMessage[]; next: { at: number; seq: number } | null }> {
    const response = await http.get(
        `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
        {
            headers: authHeaders(jwt),
            params: after ? { limit, afterAt: after.at, afterSeq: after.seq } : { limit },
            timeout: 20_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw new PingPeerError('not_found', `failed to load messages for ${sessionId} (${detail})`)
    }
    const rows = Array.isArray(response.data?.messages) ? response.data.messages : []
    const out: InspectPeerMessage[] = []
    for (const row of rows) {
        if (!isObject(row)) continue
        // A future scheduled message is not part of the turn being watched.
        if (watch && row.invokedAt == null && typeof row.scheduledAt === 'number') continue
        const isUser = isObject(row.content) && row.content.role === 'user'
        const snippet = watch && isReadyEvent(row.content)
            ? { id: '', role: 'ready', text: '', createdAt: null }
            // A text-less user row still bounds the watched turn.
            : extractInspectMessageSnippet(row.content, watch) ?? (watch && isUser ? { id: '', role: 'user', text: '', createdAt: null } : null)
        if (!snippet) continue
        out.push({
            ...snippet,
            id: typeof row.id === 'string' ? row.id : snippet.id,
            createdAt: typeof row.createdAt === 'number' ? row.createdAt : null,
            ...(watch ? {
                seq: typeof row.seq === 'number' ? row.seq : undefined,
                invokedAt: typeof row.invokedAt === 'number' ? row.invokedAt : null
            } : {}),
            ...(typeof row.localId === 'string' ? { localId: row.localId } : {})
        })
    }
    const page = response.data?.page
    const next = after && page?.hasMore === true && typeof page.nextAfterAt === 'number' && typeof page.nextAfterSeq === 'number'
        ? { at: page.nextAfterAt, seq: page.nextAfterSeq }
        : null
    return { messages: out, next }
}

/**
 * Resolve a peer by id/prefix and return metadata + recent text messages.
 * Read-only: never resumes inactive sessions (unlike `pingPeer`).
 */
export async function inspectPeer(options: InspectPeerOptions): Promise<InspectPeerResult> {
    assertPeerToolsEnabled()
    const prefix = normalizeSessionIdPrefix(options.sessionIdPrefix ?? '')
    if (!prefix) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }
    const messageLimit = clampInspectMessageLimit(options.messageLimit)

    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios

    const jwt = await exchangeJwt(apiUrl, accessToken, http)
    const sessions = await listSessions(apiUrl, jwt, http)
    // Durable address: resolve hub id/agentSessionId, then follow /clear
    // supersession and hub-side merge redirects so a stale id still resolves.
    const matched = await resolvePeerSessionTarget(sessions, prefix, {
        fetchSession: (sessionId) => tryGetSession(apiUrl, jwt, sessionId, http)
    })
    const live = await getSession(apiUrl, jwt, matched.id, http)
    const meta = live.metadata ?? matched.metadata ?? null
    const [{ messages }, machineLabels] = await Promise.all([
        fetchSessionMessages(apiUrl, jwt, matched.id, messageLimit, http),
        fetchMachineLabels(apiUrl, jwt, http)
    ])

    return {
        sessionId: matched.id,
        name: resolvePeerSessionLabel({ ...matched, metadata: meta ?? matched.metadata ?? null }),
        active: live.active,
        thinking: Boolean(live.thinking),
        flavor: typeof meta?.flavor === 'string' ? meta.flavor : null,
        path: typeof meta?.path === 'string' ? meta.path : null,
        machine: resolveMachineLabel(meta?.machineId, machineLabels) ?? null,
        lifecycleState: typeof meta?.lifecycleState === 'string' ? meta.lifecycleState : null,
        updatedAt: typeof live.updatedAt === 'number'
            ? live.updatedAt
            : typeof matched.updatedAt === 'number'
                ? matched.updatedAt
                : null,
        messages
    }
}

/** Human/agent-readable report for MCP tool results and CLI stdout. */
export function formatInspectPeerReport(result: InspectPeerResult): string {
    const lines: string[] = [
        `sessionId: ${result.sessionId}`,
        `path: /sessions/${result.sessionId}`,
        `name: ${result.name}`,
        `flavor: ${result.flavor ?? '(unknown)'}`,
        `active: ${result.active}`,
        `thinking: ${result.thinking}`,
        `lifecycle: ${result.lifecycleState ?? '(none)'}`,
        `machine: ${result.machine ?? '(unknown)'}`,
        `cwd: ${result.path ?? '(unknown)'}`,
        `updatedAt: ${result.updatedAt ?? '(unknown)'}`,
        `messages (text snippets, newest page): ${result.messages.length}`
    ]
    if (result.messages.length === 0) {
        lines.push('(no extractable user/assistant text in this page)')
    } else {
        for (const message of result.messages) {
            lines.push(`[${message.role}] ${message.text}`)
        }
    }
    return lines.join('\n')
}

// ── set-mode (permission mode of an existing session) ──────────────────────

export type SetPeerPermissionModeOptions = {
    sessionIdPrefix: string
    mode: string
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
}

export type SetPeerPermissionModeResult = {
    sessionId: string
    name: string
    flavor: string
    mode: string
    active: boolean
}

/**
 * Same route the web permission picker uses. Active sessions apply it live;
 * inactive ones keep it for the next resume (hub SyncEngine.applySessionConfig).
 */
export async function setPeerPermissionMode(options: SetPeerPermissionModeOptions): Promise<SetPeerPermissionModeResult> {
    const prefix = normalizeSessionIdPrefix(options.sessionIdPrefix ?? '')
    const mode = (options.mode ?? '').trim()
    if (!prefix) {
        throw new PingPeerError('bad_args', 'session id prefix is required')
    }
    if (!mode) {
        throw new PingPeerError('bad_args', 'mode is required')
    }

    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios

    const jwt = await exchangeJwt(apiUrl, accessToken, http)
    const sessions = await listSessions(apiUrl, jwt, http)
    // Permission changes stay on the requested hub row — do not follow /clear successors.
    const matched = resolveSessionByHubIdOrPrefix(sessions, prefix)
    const live = await getSession(apiUrl, jwt, matched.id, http, { followRedirects: false })
    // Hub treats a missing flavor as claude; mirror it so the allowed list matches.
    const flavor = live.metadata?.flavor ?? matched.metadata?.flavor ?? 'claude'
    const allowed: readonly string[] = getPermissionModesForFlavor(flavor)
    if (allowed.length === 0) {
        throw new PingPeerError('bad_args', `${flavor} sessions do not support permission modes`)
    }
    if (!allowed.includes(mode)) {
        throw new PingPeerError(
            'bad_args',
            `invalid mode '${mode}' for ${flavor}; allowed: ${allowed.join(', ')}`
        )
    }

    const response = await http.post(
        `${apiUrl}/api/sessions/${encodeURIComponent(matched.id)}/permission-mode`,
        { mode },
        {
            headers: authHeaders(jwt),
            timeout: 30_000,
            validateStatus: () => true
        }
    )
    if (response.status < 200 || response.status >= 300 || response.data?.ok !== true) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw new PingPeerError('apply_failed', `set-mode failed: ${detail}`)
    }

    return {
        sessionId: matched.id,
        name: resolvePeerSessionLabel({ ...matched, metadata: live.metadata ?? matched.metadata ?? null }),
        flavor,
        mode,
        active: live.active
    }
}

// ── Peer reply forwarding ───────────────────────────────────────────

const REPLY_POLL_MS = 10_000
const REPLY_TIMEOUT_MS = 6 * 60 * 60 * 1000
// ponytail: fallback for a dropped `ready` event (sent droppable while the peer's socket is down).
const IDLE_FALLBACK_POLLS = 60
const SEND_ATTEMPTS = 3

/** Flavors whose remote launchers post a `ready` event at turn end; Pi does not. */
const PEER_REPLY_FLAVORS = new Set(['claude', 'codex', 'cursor', 'opencode', 'copilot', 'kimi', 'grok', 'dsh', 'agy'])

export function supportsPeerReply(flavor: string | null | undefined): boolean {
    return PEER_REPLY_FLAVORS.has(flavor ?? 'claude')
}

async function fetchTaskState(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    localId: string,
    http: AxiosInstance
): Promise<{ state: 'invoked'; invokedAt: number } | { state: 'queued' | 'gone' }> {
    const response = await http.post(
        `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages/queued-state`,
        { localIds: [localId] },
        { headers: authHeaders(jwt), timeout: 20_000, validateStatus: () => true }
    )
    if (response.status < 200 || response.status >= 300) {
        throw new PingPeerError('not_found', `failed to load task state for ${sessionId} (HTTP ${response.status})`)
    }
    const list = (key: string): unknown[] => Array.isArray(response.data?.[key]) ? response.data[key] : []
    const invoked = list('invokedLocalMessages').find((entry: any) => entry?.localId === localId) as { invokedAt?: unknown } | undefined
    if (typeof invoked?.invokedAt === 'number') return { state: 'invoked', invokedAt: invoked.invokedAt }
    return [...list('queuedLocalIds'), ...list('indeterminateLocalIds')].includes(localId) ? { state: 'queued' } : { state: 'gone' }
}

const ROWS_PAGE = 200

/** An after-cursor that includes every row positioned at `at` (the hub requires afterSeq >= 1). */
function cursorBefore(at: number): { at: number; seq: number } {
    return { at: at - 1, seq: Number.MAX_SAFE_INTEGER }
}

async function fetchRowsAfter(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    after: { at: number; seq: number },
    http: AxiosInstance
): Promise<InspectPeerMessage[]> {
    const rows: InspectPeerMessage[] = []
    for (let cursor: typeof after | null = after; cursor;) {
        const page = await fetchSessionMessages(apiUrl, jwt, sessionId, ROWS_PAGE, http, true, cursor)
        rows.push(...page.messages)
        cursor = page.next
    }
    return rows
}

export type ForwardPeerReplyOptions = {
    peerSessionId: string
    /** `PingPeerResult.localId` of the task whose reply is awaited. */
    taskLocalId: string
    callerSessionId: string
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    sleep?: (ms: number) => Promise<void>
    now?: () => number
}

/**
 * Wait for the peer to finish its turn, then post its latest reply into the
 * caller session. The caller wakes with the answer instead of polling.
 * ponytail: polls from this CLI process; if it exits first, the reply stays only in the peer session.
 */
export async function forwardPeerReply(options: ForwardPeerReplyOptions): Promise<void> {
    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    const sleep = options.sleep ?? defaultSleep
    const now = options.now ?? Date.now
    const deadline = now() + REPLY_TIMEOUT_MS
    let name = options.peerSessionId.slice(0, 8)
    let reply: InspectPeerMessage | undefined
    let latest: InspectPeerMessage | undefined
    let laterPrompts = 0
    // Confirm on two polls in a row: a `ready` left by the previous turn can trail the task row.
    let endedPolls = 0
    let idlePolls = 0
    let canceled = false
    let consumed = false
    let anchor: { at: number; seq: number } | undefined
    const finished = () => endedPolls >= 2 || idlePolls >= IDLE_FALLBACK_POLLS
    while (!canceled && !finished() && now() < deadline) {
        await sleep(REPLY_POLL_MS)
        try {
            const jwt = await exchangeJwt(apiUrl, accessToken, http)
            const session = await getSession(apiUrl, jwt, options.peerSessionId, http)
            name = resolvePeerSessionLabel(session)
            // Anchor once on the task row, then page forward from it. Queued rows are always on the latest
            // page; a consumed row sits at its invokedAt.
            if (!anchor) {
                const { messages: latest } = await fetchSessionMessages(apiUrl, jwt, options.peerSessionId, 50, http, true)
                const row = latest.find((m) => m.localId === options.taskLocalId)
                if (row?.createdAt != null) anchor = cursorBefore(row.createdAt)
            }
            let rows = anchor ? await fetchRowsAfter(apiUrl, jwt, options.peerSessionId, anchor, http) : []
            let task = rows.find((m) => m.localId === options.taskLocalId)
            if (!task) {
                const state = await fetchTaskState(apiUrl, jwt, options.peerSessionId, options.taskLocalId, http)
                // The hub deletes canceled rows.
                canceled = state.state === 'gone'
                if (state.state !== 'invoked') throw new PingPeerError('not_found', 'task row not found')
                anchor = cursorBefore(state.invokedAt)
                rows = await fetchRowsAfter(apiUrl, jwt, options.peerSessionId, anchor, http)
                task = rows.find((m) => m.localId === options.taskLocalId)
                if (!task) throw new PingPeerError('not_found', 'task row not found')
            }
            consumed = task.invokedAt != null
            const after = rows.slice(rows.indexOf(task) + 1)
            const last = after.filter((m) => m.role !== 'user').at(-1)
            // Rows are ordered by consumption, so the answer ends at the next prompt the peer took on its own;
            // prompts consumed together with the task share its turn. The hub does not persist whether that
            // prompt steered this turn or started a new one, so the latest reply is reported alongside.
            const isText = (m: InspectPeerMessage) => m.role !== 'user' && m.role !== 'ready'
            const isLaterPrompt = (m: InspectPeerMessage) => m.role === 'user' && m.invokedAt != null && m.invokedAt !== task!.invokedAt
            const next = after.findIndex(isLaterPrompt)
            reply = consumed ? (next === -1 ? after : after.slice(0, next)).filter(isText).at(-1) : undefined
            latest = consumed && next !== -1 ? after.slice(next).filter(isText).at(-1) : undefined
            laterPrompts = after.filter(isLaterPrompt).length
            const ended = consumed && !session.thinking && last?.role === 'ready'
            // The hub keeps an unconsumed peer task for replay, so a peer that went offline before reading it
            // may still run it after a resume: only a stop after consumption ends the watch.
            endedPolls = consumed && (ended || !session.active) ? endedPolls + 1 : 0
            idlePolls = consumed && !session.thinking ? idlePolls + 1 : 0
        } catch {
            endedPolls = 0
            idlePolls = 0
        }
    }
    const link = `[${name}](/sessions/${options.peerSessionId})`
    const text = canceled
        ? `The task sent to peer ${link} was canceled before it ran.`
        : !finished()
        ? `Peer ${link} has not finished after ${REPLY_TIMEOUT_MS / 3_600_000}h; check it with inspect_peer.`
        : latest
            ? `Reply from peer ${link}:\n\n${reply?.text ?? '(nothing before its next message)'}\n\n`
                + `The peer then took ${laterPrompts} more message(s), a steer or a later task, before its turn ended. Its latest reply:\n\n${latest.text}`
        : reply
            ? `Reply from peer ${link}:\n\n${reply.text}`
            : `Peer ${link} stopped without replying.`
    // One localId across retries so a resend after a lost response is not stored twice.
    const localId = createPeerMessageLocalId()
    for (let attempt = 1; ; attempt++) {
        try {
            const jwt = await exchangeJwt(apiUrl, accessToken, http)
            // A busy caller gets the reply the way the Hub delivers the user's own follow-ups.
            // A retry queues: it also covers a Hub that predates `default`.
            await sendMessage(apiUrl, jwt, options.callerSessionId, text, localId, http, attempt === 1 ? 'default' : 'queue')
            return
        } catch (error) {
            if (attempt >= SEND_ATTEMPTS) throw error
            await sleep(REPLY_POLL_MS)
        }
    }
}
