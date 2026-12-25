/**
 * Session-credentialed fleet content search (MCP `search_content`).
 *
 * Wraps POST `/api/sessions/content-search` using the same CLI_API_TOKEN →
 * JWT exchange as `search_peers` / `ping_peer` (shared helpers from
 * `pingPeer.ts` — no second JWT dance). Always POST, even for a single/no
 * session scope: a GET would put the query text in the hub's access logs.
 * Never treats auth or backend failure as an empty match list: a hand-minted
 * or expired JWT returning 401/403 must surface as an error, not an
 * indistinguishable "no matches".
 *
 * One result per matching session, not per matching message: the hub's
 * query keeps only the highest-ranked message per session
 * (`hub/src/store/messageContentSearch.ts`'s `session_rank = 1`), so a
 * session with several matching messages still contributes exactly one row
 * with one representative snippet — even when `sessionId` scopes to that
 * one session.
 */

import type { AxiosInstance } from 'axios'
import axios from 'axios'
import { isPeerToolsDisabled } from '@/modules/common/peerTools'
import { normalizeDisplayedPeerTitle } from '@hapi/protocol/peerDisplayTitle'
import {
    PingPeerError,
    authHeaders,
    exchangeJwt,
    resolveAccessToken,
    resolveApiUrl
} from '@/modules/pingPeer/pingPeer'

export type SearchContentErrorCode =
    | 'bad_args'
    | 'disabled'
    | 'auth_failed'
    | 'backend_failed'
    | 'unavailable'

export class SearchContentError extends Error {
    readonly code: SearchContentErrorCode

    constructor(code: SearchContentErrorCode, message: string) {
        super(message)
        this.name = 'SearchContentError'
        this.code = code
    }
}

export type SearchContentMatch = {
    sessionId: string
    name: string | null
    path: string | null
    flavor: string | null
    agentSessionId: string | null
    messageId: string
    role: string
    seq: number
    createdAt: number
    snippet: string
    /**
     * This message's own FTS index entry was truncated (very long message).
     * A query term past the indexed prefix would not have matched, so this
     * snippet can under-represent the message and a real match elsewhere in
     * it may not have surfaced at all.
     */
    truncated: boolean
}

export type SearchContentResult = {
    matches: SearchContentMatch[]
    /** Count of matching sessions (one snippet per session) — not a message count. */
    total: number
    /**
     * At least one message in scope has its own FTS index entry truncated
     * (hub's is_truncated/short_index_truncated) — NOT a search scan cap.
     * A query term past that message's indexed prefix would never have
     * matched, so a real hit can be missing from `matches` entirely, even
     * when `matches` is empty. Raising `limit` cannot recover this; it only
     * affects how many already-found rows come back.
     */
    hasPotentiallyIncompleteResults: boolean
    /** The `limit` actually sent to the hub for this search. */
    requestedLimit: number
    /**
     * Unique sessionId/sessionIds count when the search was scoped; null for
     * an unscoped (whole-namespace) search. A scoped search can never return
     * more matches than sessions in scope — reaching that ceiling means the
     * scope is exhausted, not that the request limit hid something.
     */
    scopedSessionCount: number | null
}

export type SearchContentOptions = {
    query: string
    /** Optional single-session scope (hub `sessionId` query / body). */
    sessionId?: string
    /**
     * Optional multi-session scope. No shipped caller (CLI command or either
     * MCP tool schema) passes this today — only the singular `sessionId`
     * above is wired up. An explicit `[]` here is indistinguishable from
     * omitted once it reaches the request (see below): a future caller that
     * passes `[]` to mean "scope to zero sessions" will get an unscoped,
     * namespace-wide search instead. Fix at the call site below if this
     * ever gets a real caller.
     */
    sessionIds?: string[]
    limit?: number
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
}

const TRIGRAM_HINT =
    'Query tip: short/common substrings match badly via trigram FTS ' +
    '(e.g. "Ian" hits Austral**ian**; "home" hits every /home/ path). Prefer distinctive nouns.'

/** Matches the hub's own content-search query cap (MAX_CONTENT_SEARCH_QUERY_CHARACTERS). */
export const MAX_QUERY_CHARS = 200
/** Matches the hub's own indexed-query floor (MIN_INDEXED_QUERY_LENGTH) — below this, FTS never indexed the term at all. */
export const MIN_QUERY_CHARS = 2
/** Hub's own absolute cap on `limit` — raising past this is not possible, so "raise limit" cannot be the advice at this value. */
export const HUB_MAX_LIMIT = 100

/**
 * Code points, not .length (UTF-16 code units) — a surrogate-pair-heavy query
 * can be under/over the hub's real character bounds while over/under the
 * same bounds in code units (one astral emoji is 2 units but 1 code point).
 * MCP schemas must use these instead of z.string().min(N)/.max(N) so every
 * entry point agrees with the hub and with each other.
 */
export function isWithinSearchContentQueryBudget(value: string): boolean {
    const codePoints = Array.from(value).length
    return codePoints >= MIN_QUERY_CHARS && codePoints <= MAX_QUERY_CHARS
}

/** Re-wrap the shared JWT exchange's PingPeerError as this module's own error contract. */
async function exchangeJwtForContentSearch(
    apiUrl: string,
    accessToken: string,
    http: AxiosInstance
): Promise<string> {
    try {
        return await exchangeJwt(apiUrl, accessToken, http)
    } catch (error) {
        if (error instanceof PingPeerError) {
            throw new SearchContentError(
                error.code === 'auth_failed' ? 'auth_failed' : 'backend_failed',
                error.message
            )
        }
        throw error
    }
}

function classifyHttpFailure(status: number, detail: string, apiUrl: string): SearchContentError {
    if (status === 401 || status === 403) {
        return new SearchContentError(
            'auth_failed',
            `content search auth failed (${detail}). Hub URL: ${apiUrl}.`
        )
    }
    if (status === 404) {
        return new SearchContentError(
            'unavailable',
            `content search endpoint missing (${detail}). Hub URL: ${apiUrl}. ` +
            'This hub build may not include message content search.'
        )
    }
    return new SearchContentError(
        'backend_failed',
        `content search failed (${detail}). Hub URL: ${apiUrl}.`
    )
}

function asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null
    }
    return value as Record<string, unknown>
}

function readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value : null
}

function readNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeMatch(row: unknown): SearchContentMatch | null {
    const record = asRecord(row)
    if (!record) return null

    // Hub shape: { session: SessionSummary, match: { messageId, role, seq, createdAt, snippet } }
    const session = asRecord(record.session) ?? record
    const match = asRecord(record.match) ?? record
    const metadata = asRecord(session.metadata)

    const sessionId = readString(session.id) ?? readString(session.sessionId) ?? readString(match.sessionId)
    const messageId = readString(match.messageId) ?? readString(match.id)
    const snippet = readString(match.snippet) ?? readString(match.text)
    if (!sessionId || !messageId || snippet === null) {
        return null
    }

    const createdAt = readNumber(match.createdAt) ?? readNumber(match.ts) ?? 0
    const seq = readNumber(match.seq) ?? 0
    const role = readString(match.role) ?? 'unknown'

    return {
        sessionId,
        name: readString(session.name)
            ?? readString(metadata?.name)
            ?? null,
        path: readString(session.path)
            ?? readString(metadata?.path)
            ?? null,
        flavor: readString(session.flavor)
            ?? readString(metadata?.flavor)
            ?? null,
        agentSessionId: readString(session.agentSessionId)
            ?? readString(metadata?.agentSessionId)
            ?? null,
        messageId,
        role,
        seq,
        createdAt,
        snippet,
        truncated: match.truncated === true
    }
}

/** Parses the hub response only — caller attaches requestedLimit/scopedSessionCount, which the body doesn't carry. */
function parseContentSearchBody(body: unknown): Omit<SearchContentResult, 'requestedLimit' | 'scopedSessionCount'> {
    const record = asRecord(body)
    if (!record) {
        throw new SearchContentError(
            'backend_failed',
            'content search returned unexpected response (not an object)'
        )
    }

    // Never accept a bare array as success without envelope — a client that
    // treats any 200 body as matches could silently miss a shape change.
    const results = Array.isArray(record.results)
        ? record.results
        : Array.isArray(record.matches)
            ? record.matches
            : null

    if (results === null) {
        // Explicit error field from hub
        if (typeof record.error === 'string' && record.error.trim()) {
            throw new SearchContentError('backend_failed', `content search failed: ${record.error}`)
        }
        throw new SearchContentError(
            'backend_failed',
            'content search returned unexpected response (missing results[]). ' +
            'Refusing to treat this as zero matches.'
        )
    }

    const matches = results
        .map((row) => normalizeMatch(row))
        .filter((row): row is SearchContentMatch => row !== null)

    const total = readNumber(record.total) ?? matches.length
    const hasPotentiallyIncompleteResults = record.hasPotentiallyIncompleteResults === true
    return { matches, total, hasPotentiallyIncompleteResults }
}

/**
 * Search transcript text across the fleet (or scoped sessions).
 * Throws SearchContentError on auth/backend failure — never returns [].
 */
export async function searchSessionContent(
    options: SearchContentOptions
): Promise<SearchContentResult> {
    // Defense-in-depth gate for HAPI_DISABLE_PEER_TOOLS, same as ping_peer /
    // search_peers (assertPeerToolsEnabled in pingPeer.ts): the MCP server and
    // CLI surface refuse earlier, but any other caller lands here.
    if (isPeerToolsDisabled()) {
        throw new SearchContentError(
            'disabled',
            'peer session tools are disabled on this machine (HAPI_DISABLE_PEER_TOOLS is set)'
        )
    }

    const query = options.query.trim()
    if (!query) {
        throw new SearchContentError('bad_args', `search query is required. ${TRIGRAM_HINT}`)
    }
    // Array.from, not .length, to count code points the same way the hub's
    // own floor/cap do (a single astral emoji is 2 UTF-16 units but 1 code
    // point — .length would wrongly pass it against a 2-character floor,
    // and a surrogate-pair-heavy query could wrongly fail an upper bound
    // measured the same inconsistent way).
    const queryCodePoints = Array.from(query).length
    if (queryCodePoints < MIN_QUERY_CHARS) {
        throw new SearchContentError(
            'bad_args',
            `query must be at least ${MIN_QUERY_CHARS} characters. ${TRIGRAM_HINT}`
        )
    }
    // Reject rather than silently truncate: a caller who typed a longer query
    // is told to narrow it, instead of unknowingly searching a different,
    // shorter query than the one they asked for.
    if (queryCodePoints > MAX_QUERY_CHARS) {
        throw new SearchContentError(
            'bad_args',
            `query must be ${MAX_QUERY_CHARS} characters or fewer (got ${queryCodePoints}); narrow it. ${TRIGRAM_HINT}`
        )
    }

    // Blank scopes fail loudly instead of being dropped: a caller who passed
    // an empty/whitespace sessionId meant to scope the search, not to widen
    // it to every session on the hub. Validated with the other input checks,
    // before any request — including the JWT exchange.
    if (options.sessionId !== undefined && !options.sessionId.trim()) {
        throw new SearchContentError('bad_args', 'sessionId must not be blank')
    }
    if (options.sessionIds?.some((id) => !id.trim())) {
        throw new SearchContentError('bad_args', 'sessionIds must not contain a blank entry')
    }

    let apiUrl: string
    let accessToken: string
    try {
        apiUrl = resolveApiUrl(options.apiUrl)
        accessToken = resolveAccessToken(options.accessToken)
    } catch (error) {
        if (error instanceof PingPeerError) {
            throw new SearchContentError('bad_args', error.message)
        }
        throw error
    }
    const http = options.http ?? axios
    const jwt = await exchangeJwtForContentSearch(apiUrl, accessToken, http)

    const limitRaw = options.limit ?? 50
    const limit = Math.min(HUB_MAX_LIMIT, Math.max(1, Math.floor(limitRaw)))

    const sessionIds = [
        ...(options.sessionId ? [options.sessionId] : []),
        ...(options.sessionIds ?? [])
    ]
        .map((id) => id.trim())
    const uniqueSessionIds = [...new Set(sessionIds)]

    let response
    try {
        // Always POST: a GET with the query text as a URL param would land the
        // search text itself in the hub's access logs. Body-only, regardless
        // of session-scope size.
        response = await http.post(
            `${apiUrl}/api/sessions/content-search`,
            {
                query,
                limit,
                // An explicit sessionIds: [] collapses to this same omitted
                // branch as "not scoped at all" — see the doc comment on
                // SearchContentOptions.sessionIds above.
                ...(uniqueSessionIds.length > 0 ? { sessionIds: uniqueSessionIds } : {})
            },
            {
                headers: authHeaders(jwt),
                timeout: 30_000,
                validateStatus: () => true
            }
        )
    } catch (error) {
        throw new SearchContentError(
            'backend_failed',
            `content search transport failed (${error instanceof Error ? error.message : String(error)}). Hub URL: ${apiUrl}.`
        )
    }

    if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        throw classifyHttpFailure(response.status, detail, apiUrl)
    }

    return {
        ...parseContentSearchBody(response.data),
        requestedLimit: limit,
        scopedSessionCount: uniqueSessionIds.length > 0 ? uniqueSessionIds.length : null
    }
}

export function formatSearchContentMatches(
    result: SearchContentResult,
    options: { query: string; maxRows?: number }
): string {
    const maxRows = options.maxRows ?? result.matches.length
    const rows = result.matches.slice(0, maxRows)
    // The query is caller-typed, not foreign content, but sanitize it anyway
    // before echoing it — defense in depth, same bar as the other dynamic
    // fields below.
    const query = normalizeDisplayedPeerTitle(options.query.trim())
    // hasPotentiallyIncompleteResults means a message IN SCOPE has its own
    // FTS index entry truncated — a query term past that message's indexed
    // prefix would never have matched, so a real hit can be missing from
    // `matches` entirely, even on a genuinely empty page. Raising `limit`
    // does not help here: it only changes how many already-found rows come
    // back, never which messages were indexed. That advice belongs with
    // `fullPage` below instead.
    const incomplete = result.hasPotentiallyIncompleteResults
        ? '\n(some message(s) in scope have a truncated search index — a match later in one of those messages may not have been found)'
        : ''
    // The hub has no true "total matches" — result.total is just the
    // returned page size. When that page exactly fills requestedLimit,
    // there is no way to tell whether more sessions matched; this is the one
    // case where "raise limit" is the right advice, not a guess. BUT a
    // scoped search can never return more matches than sessions in scope —
    // if the scope is no larger than requestedLimit, filling the page means
    // the scope is exhausted, not that the limit hid anything.
    const limitCouldHideMore = result.scopedSessionCount === null
        || result.scopedSessionCount > result.requestedLimit
    // "raise limit" is not actionable once requestedLimit is already the
    // hub's own absolute cap — there is nowhere higher to raise it to.
    // Narrowing the query or scoping to specific sessions is the only lever
    // left at that point.
    const fullPage = result.matches.length === result.requestedLimit && limitCouldHideMore
        ? result.requestedLimit >= HUB_MAX_LIMIT
            ? `\n(this page is full at the hub's own cap of ${HUB_MAX_LIMIT} — ` +
              `the hub does not report a true total, so more sessions may match; narrow the query or scope to specific sessions)`
            : `\n(this page is full at the requested limit of ${result.requestedLimit} — ` +
              `the hub does not report a true total, so more sessions may match; raise limit if you expect more)`
        : ''
    // Different from `incomplete` above: this is a specific row the hub DID
    // return, whose own snippet came from a truncated index — the row is
    // present, but its content (and a hit later in that same message) may
    // be incomplete.
    const anyTruncated = rows.some((match) => match.truncated)
    const truncationNote = anyTruncated
        ? '\n(one or more matches came from a message whose search index was truncated — a term later in that message may not have matched)'
        : ''
    if (rows.length === 0) {
        // "Real empty" means auth/backend succeeded (not an indistinguishable
        // failure) — it does NOT mean the search was complete. Don't assert
        // completeness in the same breath as `incomplete` below qualifies it.
        const emptyQualifier = result.hasPotentiallyIncompleteResults
            ? '(Auth/backend succeeded, but the search may not be complete — see below.)'
            : '(This is a real empty result — auth/backend succeeded.)'
        return (
            `No transcript matches for '${query}'. ` +
            `${emptyQualifier} ${TRIGRAM_HINT}` +
            incomplete +
            fullPage
        )
    }

    const lines = rows.map((match, index) => {
        // Session name/path is foreign content (another session's own
        // metadata) — same sanitize-before-display bar as the snippet below.
        const rawLabel = match.name
            ?? (match.path ? match.path.split('/').filter(Boolean).pop() ?? null : null)
            ?? match.sessionId.slice(0, 8)
        const label = normalizeDisplayedPeerTitle(rawLabel)
        const when = match.createdAt
            ? new Date(match.createdAt).toISOString()
            : '?'
        // Transcript text from another session is untrusted — never echo its
        // raw control/escape sequences to a terminal.
        const snippet = normalizeDisplayedPeerTitle(match.snippet).slice(0, 160)
        return (
            // Full id, not a prefix: this is what the caller pastes into
            // inspect_peer / ping_peer, and a truncated prefix risks an
            // ambiguous-match error there if another session shares it.
            `${index + 1}. ${label}  id=${match.sessionId}  ` +
            `${match.role} @ ${when}${match.truncated ? '  [index truncated]' : ''}\n` +
            `   ${snippet}`
        )
    })

    // Already-fetched but not printed — a maxRows/display cap, distinct from
    // requestedLimit/fullPage above: these rows exist locally, raising
    // maxRows (not the hub limit) is what surfaces them.
    const more = result.total > rows.length
        ? `\n… ${result.total - rows.length} more already fetched (raise maxRows to see them)`
        : ''
    // Label what's actually listed below when maxRows cut the page short —
    // "Found 50" above a 10-row list reads as if all 50 are shown.
    const countLabel = rows.length < result.total
        ? `Found ${result.total} matching session(s) for '${query}', showing ${rows.length}`
        : `Found ${result.total} matching session(s) for '${query}'`

    return (
        // "matching session(s)", not "message match(es)": the hub's query
        // keeps only the top-ranked (session_rank = 1) message per session,
        // so result.total is a session count — a session with several
        // matching messages still contributes exactly one row/one snippet.
        `${countLabel} (one representative snippet per session):\n` +
        lines.join('\n') +
        more +
        incomplete +
        fullPage +
        truncationNote +
        `\n\nThen: inspect_peer / ping_peer with a listed session id. ${TRIGRAM_HINT}`
    )
}

export function exitCodeForSearchContentError(error: SearchContentError): number {
    switch (error.code) {
        case 'bad_args':
        case 'disabled':
            return 2
        case 'auth_failed':
            return 3
        case 'unavailable':
            return 4
        case 'backend_failed':
            return 5
        default:
            return 1
    }
}

/** Duck-type across module copies — `instanceof` alone can miss and fall through. */
export function isSearchContentError(error: unknown): error is SearchContentError {
    if (error instanceof SearchContentError) {
        return true
    }
    if (!error || typeof error !== 'object') {
        return false
    }
    const record = error as { name?: unknown; code?: unknown }
    return record.name === 'SearchContentError' && typeof record.code === 'string'
}

/**
 * Fail the process with a non-zero code. Sets exitCode before exit so callers
 * that only observe process.exitCode (or a delayed exit) still see failure.
 */
export function failSearchContent(error: unknown): never {
    if (isSearchContentError(error)) {
        const code = exitCodeForSearchContentError(error)
        process.exitCode = code
        process.exit(code)
    }
    process.exitCode = 1
    process.exit(1)
}

/** Exported for tests — keep parse strict. */
export const _test = {
    parseContentSearchBody,
    normalizeMatch,
    TRIGRAM_HINT,
    isSearchContentError,
    failSearchContent
}
