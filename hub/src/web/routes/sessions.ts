import { isDeepStrictEqual } from 'node:util'
import { compareSessionSummaries } from '@hapi/protocol'
import {
    AiSessionSearchRequestSchema,
    ATTACHED_JOB_STALE_MS,
    AcknowledgeModelErrorRequestSchema,
    AttachedJobPatchSchema,
    AttachedJobSchema,
    isAttachedJobStale,
    AttachedJobUpsertSchema,
    BridgeModelErrorRequestSchema,
    SessionReadStateRequestSchema,
    CursorMigrateToAcpRequestSchema,
    DeleteUploadRequestSchema,
    ForkConversationRequestSchema,
    ForkPreviewRequestSchema,
    BranchConversationRequestSchema,
    ImplementCodexPlanRequestSchema,
    InitChunkedUploadRequestSchema,
    getPermissionModesForFlavor,
    isLiveLifecycleState,
    isPermissionModeAllowedForFlavor,
    RenameSessionRequestSchema,
    resolveMaxUploadBytes,
    SetSessionPinnedRequestSchema,
    ResumeSessionRequestSchema,
    RewindConversationRequestSchema,
    SCRATCHLIST_MAX_ENTRIES,
    ScratchlistEntryCreateRequestSchema,
    ScratchlistEntryUpdateRequestSchema,
    SessionCollaborationModeRequestSchema,
    SessionCopilotAgentModeRequestSchema,
    SessionEffortRequestSchema,
    SessionModelReasoningEffortRequestSchema,
    SessionServiceTierRequestSchema,
    SessionModelRequestSchema,
    SessionPermissionModeRequestSchema,
    SetExternalRefsRequestSchema,
    UpsertExternalRefRequestSchema,
    upsertGithubPrIntoExternalRefs,
    UpdateSessionSummaryRequestSchema,
    supportsModelChange,
    supportsEffort,
    SetSessionBlockedAckRequestSchema,
    usesEffortWithModelChange,
    usesModelReasoningEffort,
    toSessionSummary,
    UPLOAD_CHUNK_MAX_BYTES,
    UploadFileRequestSchema
} from '@hapi/protocol'
import { RPC_TARGET_MISSING_ERROR_CODE } from '@hapi/protocol/rpcMethods'
import type { SlashCommand } from '@hapi/protocol/apiTypes'
import { Hono, type Context } from 'hono'
import { getConfiguration } from '../../configuration'
import { bodyLimit } from 'hono/body-limit'
import type { SyncEngine, Session } from '../../sync/syncEngine'
import { RpcTargetMissingError } from '../../sync/rpcGateway'
import type { WebAppEnv } from '../middleware/auth'
import { loadScratchlistAttachmentLimitsFromEnv } from '../../config/scratchlistAttachmentLimits'
import { validateScratchlistAttachmentsForWrite, scratchlistSessionBytesBeforeForPut } from '../../scratchlistAttachments/validate'
import { TitleSuggestionError } from '../../sync/titleSuggestion'
import {
    AiSessionSearchError,
    resolveAiSearchAgents,
    runAiSessionSearch
} from '../../sync/aiSessionSearch'
import { getSettingsFile, readSettingsOrThrow } from '../../config/settings'
import { mapExternalRefRouteError } from '../../sync/externalRefErrors'
import {
    MAX_CONTENT_SEARCH_SESSION_SCOPE_BYTES,
    serializeContentSearchSessionIds
} from '../../store/messageContentSearch'
import { ArchiveCleanupError } from '../../sync/archiveCleanupError'
import { BlockedAckMissingKeyError } from '../../sync/sessionCache'
import { requireSessionFromParam, requireSyncEngine } from './guards'
import { normalizeSessionSearchQuery, scoreSessionSearchMatch } from './sessionSearchMatch'

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
// Leave room for the query, limit, and JSON envelope; the serialized session
// scope itself remains bounded by MAX_CONTENT_SEARCH_SESSION_SCOPE_BYTES.
const MAX_CONTENT_SEARCH_REQUEST_BYTES = MAX_CONTENT_SEARCH_SESSION_SCOPE_BYTES + 4 * 1024
// AI search takes the whole scope in one request, so one submit makes one
// ranking call. The hub splits it for the content index. Fits ~100k sessions.
const MAX_AI_SEARCH_REQUEST_BYTES = 4 * 1024 * 1024
const MAX_CONTENT_SEARCH_QUERY_CHARACTERS = 200

export type SessionsRouteOptions = {
    isGithubPrAwarenessEnabled?: () => boolean
}

function defaultGithubPrAwarenessEnabled(): boolean {
    try {
        return getConfiguration().githubPrAwareness
    } catch {
        return false
    }
}

function uploadErrorStatus(code?: string): 400 | 404 | 409 | 413 | 500 | 503 {
    switch (code) {
        case 'upload_too_large':
        case 'upload_chunk_too_large':
            return 413
        case 'upload_not_found':
            return 404
        case 'upload_conflict':
        case 'upload_incomplete':
        case 'upload_size_mismatch':
            return 409
        case 'upload_invalid_chunk':
            return 400
        case RPC_TARGET_MISSING_ERROR_CODE:
            return 503
        default:
            return 500
    }
}

async function readBoundedChunkBytes(
    raw: Request,
    maxBytes: number
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; status: 400 | 413; code: string; error: string }> {
    const rawLength = raw.headers.get('content-length')
    if (rawLength !== null && rawLength.trim().length > 0) {
        const trimmed = rawLength.trim()
        if (!/^\d+$/.test(trimmed)) {
            return {
                ok: false,
                status: 400,
                code: 'upload_invalid_chunk',
                error: 'Invalid Content-Length header'
            }
        }
        if (Number(trimmed) > maxBytes) {
            return {
                ok: false,
                status: 413,
                code: 'upload_chunk_too_large',
                error: 'Chunk exceeds maximum size (8MB)'
            }
        }
    }

    const body = raw.body
    if (!body) {
        return {
            ok: false,
            status: 400,
            code: 'upload_invalid_chunk',
            error: 'Chunk body must not be empty'
        }
    }

    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) {
                break
            }
            if (!value || value.byteLength === 0) {
                continue
            }
            totalBytes += value.byteLength
            if (totalBytes > maxBytes) {
                await reader.cancel().catch(() => {})
                return {
                    ok: false,
                    status: 413,
                    code: 'upload_chunk_too_large',
                    error: 'Chunk exceeds maximum size (8MB)'
                }
            }
            chunks.push(value)
        }
    } finally {
        reader.releaseLock()
    }

    if (totalBytes === 0) {
        return {
            ok: false,
            status: 400,
            code: 'upload_invalid_chunk',
            error: 'Chunk body must not be empty'
        }
    }

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
        combined.set(chunk, offset)
        offset += chunk.byteLength
    }
    return { ok: true, bytes: combined }
}

function commandsFromMetadataSlashCommands(names: readonly string[] | undefined): SlashCommand[] {
    if (!names?.length) {
        return []
    }

    return names
        .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
        .map((name) => ({
            name,
            source: 'builtin'
        }))
}

function mergeSlashCommands(
    primary: readonly SlashCommand[],
    fallback: readonly SlashCommand[]
): SlashCommand[] {
    const commandMap = new Map<string, SlashCommand>()
    for (const command of [...fallback, ...primary]) {
        commandMap.set(command.name, command)
    }
    return Array.from(commandMap.values())
}

function estimateBase64Bytes(base64: string): number {
    const len = base64.length
    if (len === 0) return 0
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
    return Math.floor((len * 3) / 4) - padding
}

export function createSessionsRoutes(
    getSyncEngine: () => SyncEngine | null,
    options: SessionsRouteOptions = {}
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const isGithubPrAwarenessEnabled = options.isGithubPrAwarenessEnabled ?? defaultGithubPrAwarenessEnabled

    app.get('/sessions', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const namespace = c.get('namespace')
        const limitRaw = c.req.query('limit')
        const parsedLimit = limitRaw === undefined ? null : Number(limitRaw)
        const limit = parsedLimit !== null && Number.isFinite(parsedLimit)
            ? Math.min(500, Math.max(1, Math.floor(parsedLimit)))
            : null
        const order = c.req.query('order')
        // Peer discovery lists live sessions only, filtered before limit truncation.
        const activeOnly = c.req.query('active') === 'true'

        let sessionRecords = engine.getSessionsByNamespace(namespace)
            .filter((session) => !activeOnly || session.active)
            .sort((a, b) => {
                // Peer discovery wants newest activity first before limit truncation.
                if (order === 'updatedAt') {
                    return b.updatedAt - a.updatedAt
                }
                return compareSessionSummaries(a, b)
            })
        if (limit !== null) {
            sessionRecords = sessionRecords.slice(0, limit)
        }
        const scheduledCounts = engine.getFutureScheduledMessageCounts(sessionRecords.map((session) => session.id))
        const nextScheduledAt = engine.getNextScheduledAtBySessionIds(sessionRecords.map((session) => session.id))
        // Watermark BEFORE reading jobs. If a mutation lands between read and
        // allocate, SSE gets version V with the new value while this response
        // would return the older value labeled V+1 — useSSE then rejects the
        // real patch as stale. Allocate first so concurrent emits always win.
        const sessionIds = sessionRecords.map((session) => session.id)
        const attachedJobVersions = new Map(
            sessionIds.map((id) => [id, engine.allocateAttachedJobVersion(id)])
        )
        const attachedJobs = engine.getPrimaryAttachedJobsBySessionIds(sessionIds)
        const sessions = sessionRecords.map((session) => {
            const summary = toSessionSummary(session, {
                attachedJob: attachedJobs.get(session.id) ?? null,
                // Same allocator as SSE emits — equal-ms terminal patches stay applyable.
                attachedJobUpdatedAt: attachedJobVersions.get(session.id) ?? 0
            })
            return {
                ...summary,
                futureScheduledMessageCount: scheduledCounts.get(session.id) ?? 0,
                nextScheduledAt: nextScheduledAt.get(session.id) ?? null
            }
        })

        return c.json({ sessions, serverTime: Date.now(), hubGeneration: engine.hubGeneration })
    })

    // Keyword inventory search — not recency-bounded like list_peers / GET ?limit=.
    // Must be registered before /sessions/:id so "search" is not treated as an id.
    // POST JSON body keeps the query out of Hono's default access log (URL+query).
    const respondToSessionMetadataSearch = (
        c: Context<WebAppEnv>,
        engine: SyncEngine,
        qRaw: string,
        limitRaw: unknown
    ) => {
        const normalizedQuery = normalizeSessionSearchQuery(qRaw)
        if (!normalizedQuery) {
            return c.json({ error: 'query field q is required', code: 'bad_args' }, 400)
        }

        const parsedLimit = limitRaw === undefined || limitRaw === null || limitRaw === ''
            ? 30
            : Number(limitRaw)
        // Cap matches GET /sessions (500). MCP/CLI public page stays ≤100; clients
        // request peerListFetchLimit (= page + caller/overflow pad, e.g. 102) so
        // hasMore stays honest after excluding the caller.
        const limit = Number.isFinite(parsedLimit)
            ? Math.min(500, Math.max(1, Math.floor(parsedLimit)))
            : 30

        const namespace = c.get('namespace')
        const ranked = engine.getSessionsByNamespace(namespace)
            .map((session) => ({
                session,
                score: scoreSessionSearchMatch(session, normalizedQuery)
            }))
            .filter((row) => row.score > 0)
            .sort((a, b) => {
                if (b.score !== a.score) {
                    return b.score - a.score
                }
                return b.session.updatedAt - a.session.updatedAt
            })
            .slice(0, limit)
            .map((row) => row.session)

        const scheduledCounts = engine.getFutureScheduledMessageCounts(ranked.map((session) => session.id))
        const nextScheduledAt = engine.getNextScheduledAtBySessionIds(ranked.map((session) => session.id))
        const sessions = ranked.map((session) => {
            const summary = toSessionSummary(session)
            return {
                ...summary,
                futureScheduledMessageCount: scheduledCounts.get(session.id) ?? 0,
                nextScheduledAt: nextScheduledAt.get(session.id) ?? null
            }
        })

        return c.json({ sessions, q: normalizedQuery })
    }

    app.post(
        '/sessions/search',
        bodyLimit({
            maxSize: 8 * 1024,
            onError: (c) => c.json({ error: 'Session search request too large' }, 413)
        }),
        async (c) => {
            const engine = requireSyncEngine(c, getSyncEngine)
            if (engine instanceof Response) {
                return engine
            }

            let body: { q?: unknown; limit?: unknown } | null
            try {
                body = await c.req.json() as { q?: unknown; limit?: unknown }
            } catch (error) {
                if (error instanceof Error && error.name === 'BodyLimitError') {
                    return c.json({ error: 'Session search request too large' }, 413)
                }
                body = null
            }
            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
                return c.json({ error: 'Invalid body' }, 400)
            }
            if (body.q !== undefined && typeof body.q !== 'string') {
                return c.json({ error: 'Invalid q' }, 400)
            }
            if (body.limit !== undefined && typeof body.limit !== 'number' && typeof body.limit !== 'string') {
                return c.json({ error: 'Invalid limit' }, 400)
            }

            const qRaw = typeof body.q === 'string' ? body.q : ''
            return respondToSessionMetadataSearch(c, engine, qRaw, body.limit)
        }
    )

    app.get('/sessions/scratchlist-status', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        return c.json({
            sessionIds: engine.getScratchlistSessionIdsByNamespace(c.get('namespace'))
        })
    })

    const respondToSessionContentSearch = (
        c: Context<WebAppEnv>,
        engine: SyncEngine,
        query: string,
        limit: number,
        sessionIds?: readonly string[]
    ) => {
        if (!query) return c.json({ results: [], hasPotentiallyIncompleteResults: false })
        if (Array.from(query).length > MAX_CONTENT_SEARCH_QUERY_CHARACTERS) {
            return c.json({ error: 'Content search query too long' }, 400)
        }

        const namespace = c.get('namespace')
        const sessionsById = new Map(
            engine.getSessionsByNamespace(namespace).map((session) => [session.id, session])
        )
        const normalizedSessionIds = sessionIds === undefined
            ? undefined
            : [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]
        const scopedSessionIds = normalizedSessionIds?.filter((sessionId) => sessionsById.has(sessionId))
        if (scopedSessionIds && serializeContentSearchSessionIds(scopedSessionIds) === null) {
            return c.json({ error: 'sessionIds too large' }, 400)
        }
        const matches = engine.searchSessionContent(query, namespace, limit, scopedSessionIds)
        const hasPotentiallyIncompleteResults = engine.hasPotentiallyIncompleteSessionContent(
            namespace,
            query,
            scopedSessionIds
        )
        const matchedSessionIds = matches.map((match) => match.sessionId)
        const scheduledCounts = engine.getFutureScheduledMessageCounts(matchedSessionIds)
        const nextScheduledAt = engine.getNextScheduledAtBySessionIds(matchedSessionIds)
        // Same job extras as GET /sessions — content-search summaries replace the
        // live list rows, so omitting attachedJob drops meters and the active-filter
        // jobs exception for matching idle sessions (#1424).
        const attachedJobVersions = new Map(
            matchedSessionIds.map((id) => [id, engine.allocateAttachedJobVersion(id)])
        )
        const attachedJobs = engine.getPrimaryAttachedJobsBySessionIds(matchedSessionIds)
        const results = matches
            .flatMap((match) => {
                const session = sessionsById.get(match.sessionId)
                if (!session) return []
                const summary = toSessionSummary(session, {
                    attachedJob: attachedJobs.get(session.id) ?? null,
                    attachedJobUpdatedAt: attachedJobVersions.get(session.id) ?? 0
                })
                return [{
                    session: {
                        ...summary,
                        futureScheduledMessageCount: scheduledCounts.get(session.id) ?? 0,
                        nextScheduledAt: nextScheduledAt.get(session.id) ?? null
                    },
                    match: {
                        messageId: match.messageId,
                        role: match.role,
                        seq: match.seq,
                        createdAt: match.createdAt,
                        snippet: match.snippet,
                        truncated: match.truncated
                    }
                }]
            })

        return c.json({ results, hasPotentiallyIncompleteResults })
    }

    app.get('/sessions/content-search', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const query = c.req.query('query')?.trim() ?? ''
        const limitRaw = Number(c.req.query('limit'))
        const limit = Number.isFinite(limitRaw)
            ? Math.min(100, Math.max(1, Math.floor(limitRaw)))
            : 50
        const searchUrl = new URL(c.req.url)
        const requestedSessionIds = searchUrl.searchParams.getAll('sessionId')
            .map((sessionId) => sessionId.trim())
            .filter(Boolean)
        const sessionIds = searchUrl.searchParams.has('sessionId')
            ? [...new Set(requestedSessionIds)]
            : undefined
        return respondToSessionContentSearch(c, engine, query, limit, sessionIds)
    })

    app.post(
        '/sessions/content-search',
        bodyLimit({
            maxSize: MAX_CONTENT_SEARCH_REQUEST_BYTES,
            onError: (c) => c.json({ error: 'Content search request too large' }, 413)
        }),
        async (c) => {
            const engine = requireSyncEngine(c, getSyncEngine)
            if (engine instanceof Response) {
                return engine
            }

            let body: {
                query?: unknown
                limit?: unknown
                sessionIds?: unknown
            } | null
            try {
                body = await c.req.json() as {
                    query?: unknown
                    limit?: unknown
                    sessionIds?: unknown
                }
            } catch (error) {
                if (error instanceof Error && error.name === 'BodyLimitError') {
                    return c.json({ error: 'Content search request too large' }, 413)
                }
                body = null
            }
            if (body === null || typeof body !== 'object' || Array.isArray(body)) {
                return c.json({ error: 'Invalid body' }, 400)
            }
            if (body.query !== undefined && typeof body.query !== 'string') {
                return c.json({ error: 'Invalid query' }, 400)
            }
            if (body.sessionIds !== undefined && (
                !Array.isArray(body.sessionIds)
                || body.sessionIds.some((sessionId) => typeof sessionId !== 'string')
            )) {
                return c.json({ error: 'Invalid sessionIds' }, 400)
            }

            const query = typeof body.query === 'string' ? body.query.trim() : ''
            const limitRaw = Number(body.limit)
            const limit = Number.isFinite(limitRaw)
                ? Math.min(100, Math.max(1, Math.floor(limitRaw)))
                : 50
            const sessionIds = body.sessionIds === undefined
                ? undefined
                : [...new Set(
                    (body.sessionIds as string[])
                        .map((sessionId) => sessionId.trim())
                        .filter(Boolean)
                )]
            return respondToSessionContentSearch(c, engine, query, limit, sessionIds)
        }
    )

    // Falling back to Auto here could send history to a recipient other than the
    // ranker the operator chose, so unreadable settings refuse the search.
    // Read from disk: the cache can still serve an earlier choice.
    const readConfiguredAiSearchConfig = async (namespace: string) => {
        try {
            const settings = await readSettingsOrThrow(getSettingsFile(getConfiguration().dataDir))
            return {
                agent: settings.aiSearchAgent ?? 'auto',
                models: settings.aiSearchModels ?? {},
                // The owner picks one of their own machines, which no other
                // namespace may use. Those keep choosing among their own.
                machineId: namespace === 'default' ? settings.aiSearchMachineId : undefined
            }
        } catch {
            throw new AiSessionSearchError(
                'settings_unreadable',
                'AI search is off because the hub settings file cannot be read. Fix settings.json and try again.',
                503
            )
        }
    }

    app.get('/sessions/ai-search/agents', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        c.header('Cache-Control', 'no-store')
        try {
            const namespace = c.get('namespace')
            const config = await readConfiguredAiSearchConfig(namespace)
            return c.json(await resolveAiSearchAgents(engine, namespace, config.agent, config.models, {
                configuredMachineId: config.machineId,
                rankerOnly: c.req.query('rankerOnly') === '1'
            }))
        } catch (error) {
            if (error instanceof AiSessionSearchError) {
                return c.json({ error: error.message, code: error.code }, error.status)
            }
            throw error
        }
    })

    // BY DESIGN, AI search has no limit on how many searches run: no rate limit,
    // no per-namespace budget, no concurrency cap. This is a decision, not an
    // omission. Such a limit has no purpose here: every search is one someone
    // typed and submitted in the web app, never sent while typing and never
    // started by an agent (it is not an MCP tool), so all it could do is refuse
    // searches people asked for. An owner who turns the feature on means it to
    // be used, and accepts that searches share the ranker's quota, including the
    // title provider's when Auto reuses it. A separate HAPI_AI_SEARCH_PROVIDER_*
    // keeps the two apart. The cost of one search is what is bounded: one model
    // call, AI_SEARCH_MAX_PROMPT_CHARACTERS of prompt, a timeout, and
    // cancellation with the client.
    app.post(
        '/sessions/ai-search',
        bodyLimit({
            maxSize: MAX_AI_SEARCH_REQUEST_BYTES,
            onError: (c) => c.json({ error: 'AI search request too large' }, 413)
        }),
        async (c) => {
            const engine = requireSyncEngine(c, getSyncEngine)
            if (engine instanceof Response) {
                return engine
            }

            let rawBody: unknown = null
            try {
                rawBody = await c.req.json()
            } catch (error) {
                if (error instanceof Error && error.name === 'BodyLimitError') {
                    return c.json({ error: 'AI search request too large' }, 413)
                }
                rawBody = null
            }

            const parsed = AiSessionSearchRequestSchema.safeParse(rawBody)
            if (!parsed.success) {
                return c.json({ error: 'Invalid AI search request' }, 400)
            }
            // Ranking sends no bytes until the model answers, which can take
            // longer than the server's idle timeout.
            c.env?.disableRequestIdleTimeout?.(c.req.raw)

            const namespace = c.get('namespace')
            try {
                const config = await readConfiguredAiSearchConfig(namespace)
                const outcome = await runAiSessionSearch(engine, {
                    namespace,
                    query: parsed.data.query,
                    limit: parsed.data.limit,
                    sessionIds: parsed.data.sessionIds,
                    configuredAgent: config.agent,
                    configuredModels: config.models,
                    configuredMachineId: config.machineId,
                    expectedRanker: parsed.data.expectedRanker,
                    settingsUnchanged: async () => isDeepStrictEqual(
                        await readConfiguredAiSearchConfig(namespace),
                        config
                    ),
                    signal: c.req.raw.signal
                })
                const matchedIds = outcome.results.map((item) => item.session.id)
                const scheduledCounts = engine.getFutureScheduledMessageCounts(matchedIds)
                const nextScheduledAt = engine.getNextScheduledAtBySessionIds(matchedIds)
                const attachedJobVersions = new Map(
                    matchedIds.map((id) => [id, engine.allocateAttachedJobVersion(id)])
                )
                const attachedJobs = engine.getPrimaryAttachedJobsBySessionIds(matchedIds)
                return c.json({
                    query: outcome.query,
                    agent: outcome.agent,
                    model: outcome.model,
                    machineId: outcome.machineId,
                    keywords: outcome.keywords,
                    candidateCount: outcome.candidateCount,
                    contentMatchCount: outcome.contentMatchCount,
                    results: outcome.results.map((item) => {
                        const summary = toSessionSummary(item.session, {
                            attachedJob: attachedJobs.get(item.session.id) ?? null,
                            attachedJobUpdatedAt: attachedJobVersions.get(item.session.id) ?? 0
                        })
                        return {
                            session: {
                                ...summary,
                                futureScheduledMessageCount: scheduledCounts.get(item.session.id) ?? 0,
                                nextScheduledAt: nextScheduledAt.get(item.session.id) ?? null
                            },
                            score: item.score,
                            reason: item.reason,
                            match: item.match
                                ? {
                                    messageId: item.match.messageId,
                                    role: item.match.role,
                                    seq: item.match.seq,
                                    createdAt: item.match.createdAt,
                                    snippet: item.match.snippet,
                                    truncated: item.match.truncated
                                }
                                : null
                        }
                    })
                })
            } catch (error) {
                if (error instanceof AiSessionSearchError) {
                    return c.json({ error: error.message, code: error.code }, error.status)
                }
                const message = error instanceof Error ? error.message : 'AI session search failed'
                return c.json({ error: message, code: 'failed' }, 502)
            }
        }
    )

    app.get('/sessions/:id/content-search', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const query = c.req.query('query')?.trim() ?? ''
        if (!query) return c.json({ matches: [], total: 0, hasPotentiallyIncompleteResults: false })
        if (Array.from(query).length > MAX_CONTENT_SEARCH_QUERY_CHARACTERS) {
            return c.json({ error: 'Content search query too long' }, 400)
        }

        const limitRaw = Number(c.req.query('limit'))
        const limit = Number.isFinite(limitRaw)
            ? Math.min(1000, Math.max(1, Math.floor(limitRaw)))
            : 500
        const result = engine.searchSessionContentMatches(
            query,
            c.get('namespace'),
            sessionResult.session.id,
            limit
        )

        return c.json({
            matches: result.matches.map(({ sessionId: _sessionId, ...match }) => match),
            total: result.total,
            hasPotentiallyIncompleteResults: result.hasPotentiallyIncompleteResults
        })
    })

    app.put('/sessions/:id/read-state', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const access = requireSessionFromParam(c, engine)
        if (access instanceof Response) return access
        // A revision belongs to one session ID. Never apply an old ID's
        // pending operation to a replacement session via alias resolution.
        if (access.sessionId !== c.req.param('id')) return c.json({ error: 'Session replaced' }, 409)
        const body = SessionReadStateRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!body.success) return c.json({ error: 'Invalid read state' }, 400)
        const result = engine.updateReadState(access.sessionId, c.get('namespace'), body.data)
        if (!result) return c.json({ error: 'Session not found' }, 404)
        return c.json(result, result.status === 'invalid' ? 400 : result.status === 'conflict' ? 409 : 200)
    })

    app.get('/sessions/:id/export', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const force = c.req.query('force') === 'true'
        const result = engine.getSessionExport(
            sessionResult.sessionId,
            sessionResult.session,
            { force }
        )
        if (result.type === 'too-large') {
            return c.json({
                type: 'too-large',
                error: 'Session export exceeds the resource limit',
                code: 'session_export_too_large',
                count: result.count,
                estimatedBytes: result.estimatedBytes,
                maxBytes: result.maxBytes
            }, 413)
        }
        if (result.type === 'warning') {
            return c.json(result)
        }

        return c.json(result.payload)
    })

    app.get('/sessions/:id', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        return c.json({ session: sessionResult.session })
    })

    app.get('/sessions/:id/external-refs', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const externalRefs = sessionResult.session.metadata?.externalRefs ?? []
        return c.json({ externalRefs })
    })

    app.put('/sessions/:id/external-refs', async (c) => {
        if (!isGithubPrAwarenessEnabled()) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SetExternalRefsRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: externalRefs is required' }, 400)
        }

        try {
            await engine.setSessionExternalRefs(sessionResult.sessionId, parsed.data.externalRefs)
            return c.json({ ok: true, externalRefs: parsed.data.externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to update external refs')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.post('/sessions/:id/external-refs/upsert', async (c) => {
        if (!isGithubPrAwarenessEnabled()) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = UpsertExternalRefRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: ref is required' }, 400)
        }

        const ref = parsed.data.ref
        try {
            const externalRefs = await engine.mutateSessionExternalRefs(sessionResult.sessionId, (current) =>
                upsertGithubPrIntoExternalRefs(current, ref)
            )
            return c.json({ ok: true, externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to upsert external ref')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.post('/sessions/:id/external-refs/remove-primary', async (c) => {
        if (!isGithubPrAwarenessEnabled()) {
            return c.json({
                error: 'GitHub PR awareness is disabled',
                code: 'github_pr_awareness_disabled'
            }, 403)
        }

        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        try {
            const externalRefs = await engine.mutateSessionExternalRefs(sessionResult.sessionId, (current) =>
                current.filter((candidate) => candidate.kind !== 'github_pr' || candidate.role !== 'primary')
            )
            return c.json({ ok: true, externalRefs })
        } catch (error) {
            const mapped = mapExternalRefRouteError(error, 'Failed to remove primary external ref')
            return c.json({ error: mapped.message }, mapped.status)
        }
    })

    app.get('/sessions/:id/cursor-chat-store', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const result = await engine.getCursorChatStoreStatus(
            sessionResult.sessionId,
            c.get('namespace')
        )
        if (result.type === 'error') {
            const status = result.code === 'session_not_found' ? 404
                : result.code === 'access_denied' ? 403
                    : result.code === 'resume_unavailable' ? 409
                        : result.code === 'no_machine_online' ? 503
                            : 500
            return c.json({ error: result.message, code: result.code }, status)
        }

        return c.json(result.status)
    })

    app.post('/sessions/:id/resume', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = body ? ResumeSessionRequestSchema.safeParse(body) : { success: true as const, data: {} }
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const { permissionMode } = parsed.data
        if (permissionMode !== undefined) {
            const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
            if (!isPermissionModeAllowedForFlavor(permissionMode, flavor)) {
                return c.json({ error: 'Invalid permission mode for session flavor' }, 400)
            }
        }

        const namespace = c.get('namespace')
        const result = await engine.resumeSession(
            sessionResult.sessionId,
            namespace,
            permissionMode !== undefined ? { permissionMode } : undefined
        )
        if (result.type === 'error') {
            const status = result.code === 'no_machine_online' ? 503
                : result.code === 'access_denied' ? 403
                    : result.code === 'session_not_found' ? 404
                        : result.code === 'resume_unavailable' ? 409
                            : 500
            return c.json({ error: result.message, code: result.code }, status)
        }

        return c.json({ type: 'success', sessionId: result.sessionId })
    })

    app.post('/sessions/:id/reopen', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: false })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const namespace = c.get('namespace')
        const result = await engine.reopenSession(sessionResult.sessionId, namespace)

        if (result.type === 'incomplete') {
            return c.json({ error: result.message, missing: result.missing }, 422)
        }

        if (result.type === 'error') {
            const status = result.code === 'no_machine_online' ? 503
                : result.code === 'access_denied' ? 403
                    : result.code === 'session_not_found' ? 404
                        : result.code === 'resume_unavailable' ? 409
                            : result.code === 'metadata_conflict' ? 409
                                : 500
            return c.json({ error: result.message, code: result.code }, status)
        }

        return c.json({
            ok: true,
            sessionId: result.sessionId,
            resumed: result.resumed,
            ...(result.cursorSessionProtocol ? { cursorSessionProtocol: result.cursorSessionProtocol } : {})
        })
    })

    app.post('/sessions/:id/upload', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = UploadFileRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const estimatedBytes = estimateBase64Bytes(parsed.data.content)
        if (estimatedBytes > MAX_UPLOAD_BYTES) {
            return c.json({ success: false, error: 'File too large (max 50MB)' }, 413)
        }

        try {
            const result = await engine.uploadFile(
                sessionResult.sessionId,
                parsed.data.filename,
                parsed.data.content,
                parsed.data.mimeType
            )
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to upload file'
            }, 500)
        }
    })

    app.post('/sessions/:id/uploads', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = InitChunkedUploadRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ success: false, error: 'Invalid body' }, 400)
        }

        const maxUploadBytes = resolveMaxUploadBytes(process.env.HAPI_MAX_UPLOAD_BYTES)
        if (parsed.data.size > maxUploadBytes) {
            return c.json({
                success: false,
                error: `File too large (max ${Math.floor(maxUploadBytes / (1024 * 1024))}MB)`,
                code: 'upload_too_large'
            }, 413)
        }

        try {
            const result = await engine.initChunkedUpload(sessionResult.sessionId, parsed.data)
            if (!result.success) {
                return c.json(result, uploadErrorStatus(result.code))
            }
            return c.json(result)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to initialize upload'
            }, 500)
        }
    })

    app.post('/sessions/:id/uploads/:uploadId/chunk', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const uploadId = c.req.param('uploadId') ?? ''
        if (!UPLOAD_ID_RE.test(uploadId)) {
            return c.json({ success: false, error: 'Invalid uploadId', code: 'upload_invalid_chunk' }, 400)
        }

        const indexRaw = c.req.query('index')
        if (indexRaw === undefined || !/^\d+$/.test(indexRaw) || !Number.isSafeInteger(Number(indexRaw))) {
            return c.json({ success: false, error: 'Invalid chunk index', code: 'upload_invalid_chunk' }, 400)
        }

        const chunkRead = await readBoundedChunkBytes(c.req.raw, UPLOAD_CHUNK_MAX_BYTES)
        if (!chunkRead.ok) {
            return c.json({
                success: false,
                error: chunkRead.error,
                code: chunkRead.code
            }, chunkRead.status)
        }

        try {
            const content = Buffer.from(chunkRead.bytes).toString('base64')
            const result = await engine.uploadFileChunk(
                sessionResult.sessionId,
                uploadId,
                Number(indexRaw),
                content
            )
            if (!result.success) {
                return c.json(result, uploadErrorStatus(result.code))
            }
            return c.json(result)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to upload chunk'
            }, 500)
        }
    })

    app.post('/sessions/:id/uploads/:uploadId/finalize', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const uploadId = c.req.param('uploadId') ?? ''
        if (!UPLOAD_ID_RE.test(uploadId)) {
            return c.json({ success: false, error: 'Invalid uploadId', code: 'upload_invalid_chunk' }, 400)
        }

        try {
            const result = await engine.finalizeChunkedUpload(sessionResult.sessionId, uploadId)
            if (!result.success) {
                return c.json(result, uploadErrorStatus(result.code))
            }
            return c.json(result)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to finalize upload'
            }, 500)
        }
    })

    app.post('/sessions/:id/uploads/:uploadId/abort', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const uploadId = c.req.param('uploadId') ?? ''
        if (!UPLOAD_ID_RE.test(uploadId)) {
            return c.json({ success: false, error: 'Invalid uploadId', code: 'upload_invalid_chunk' }, 400)
        }

        try {
            const result = await engine.abortChunkedUpload(sessionResult.sessionId, uploadId)
            if (!result.success) {
                return c.json(result, uploadErrorStatus(result.code))
            }
            return c.json(result)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to abort upload'
            }, 500)
        }
    })

    app.post('/sessions/:id/upload/delete', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = DeleteUploadRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        try {
            const result = await engine.deleteUploadFile(sessionResult.sessionId, parsed.data.path)
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to delete upload'
            }, 500)
        }
    })

    app.post('/sessions/:id/abort', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        await engine.abortSession(sessionResult.sessionId)
        return c.json({ ok: true })
    })

    app.post('/sessions/:id/branch', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const source = requireSessionFromParam(c, engine)
        if (source instanceof Response) return source
        const parsed = BranchConversationRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid branch options' }, 400)
        const result = await engine.branchConversation(source.sessionId, c.get('namespace'), parsed.data)
        if (result.type === 'error') return c.json({ error: result.message }, 409)
        return c.json({ sessionId: result.sessionId, ...(result.warning ? { warning: result.warning } : {}) })
    })

    app.post('/sessions/:id/fork', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const rawBody = await c.req.text()
        let body: unknown = {}
        if (rawBody.trim()) {
            try {
                body = JSON.parse(rawBody)
            } catch {
                return c.json({ error: 'Invalid JSON body' }, 400)
            }
        }
        const parsed = ForkConversationRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const result = await engine.forkConversation(
            sessionResult.sessionId,
            c.get('namespace'),
            parsed.data.messageLocalId,
            parsed.data.latestCompleted,
            parsed.data.boundary
        )
        if (result.type === 'error') {
            return c.json({ error: result.message, ...(result.code ? { code: result.code } : {}) }, 409)
        }
        return c.json({ sessionId: result.sessionId })
    })

    app.post('/sessions/:id/fork-preview', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = ForkPreviewRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const result = await engine.forkPreview(
            sessionResult.sessionId,
            c.get('namespace'),
            parsed.data.intent,
            parsed.data.messageLocalId
        )
        if (result.type === 'error') {
            return c.json({ error: result.message }, 409)
        }
        return c.json(result.preview)
    })

    app.post('/sessions/:id/rewind', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const body = await c.req.json().catch(() => null)
        const parsed = RewindConversationRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        // Every rewind boundary token is minted on an active source, so a
        // confirm arriving on an inactive one is a moved boundary the engine
        // must re-check (boundary_moved refresh), mirroring the fork route.
        // Legacy token-less rewinds keep the session_inactive 409.
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: !parsed.data.boundary })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const result = await engine.rewindConversation(
            sessionResult.sessionId,
            c.get('namespace'),
            parsed.data.messageLocalId,
            parsed.data.boundary
        )
        if (result.type === 'error') {
            return c.json({
                error: result.message,
                code: result.code,
                hydrateFailed: result.hydrateFailed === true
            }, result.hydrateFailed ? 500 : 409)
        }
        return c.json({ success: true as const })
    })

    app.post('/sessions/:id/archive', async (c) => {
        // tiann/hapi#916: relax the blanket `requireActive: true` guard so
        // the endpoint is idempotent for already-archived rows AND can clean
        // up split-brain rows after a hub-restart cascade (inactive in cache
        // but metadata.lifecycleState still 'running'). Normal inactive rows
        // that are not archived (completed stubs, UI Delete/Reopen targets)
        // keep the old 409 contract.
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const lifecycleState = sessionResult.session.metadata?.lifecycleState
        const runnerOwned = sessionResult.session.metadata?.startedBy === 'runner'
            || sessionResult.session.metadata?.startedFromRunner === true
        if (!runnerOwned && !sessionResult.session.active && lifecycleState === 'archived') {
            return c.json({ ok: true, alreadyArchived: true })
        }

        // tiann/hapi#1820: `idle` is a live lifecycle too — a session the hub
        // reconciled as keepalive-only must stay archivable once its socket
        // finally drops, exactly like a stale `running` row.
        if (!sessionResult.session.active && !isLiveLifecycleState(lifecycleState)
            && !(runnerOwned && lifecycleState === 'archived')) {
            return c.json({ error: 'Session is inactive' }, 409)
        }

        try {
            await engine.archiveSession(sessionResult.sessionId)
        } catch (error) {
            if (error instanceof ArchiveCleanupError) {
                return c.json({ error: error.message, code: error.code }, error.status)
            }
            throw error
        }
        return c.json({ ok: true })
    })

    app.post('/sessions/:id/model-error/acknowledge', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = AcknowledgeModelErrorRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }

        try {
            await engine.acknowledgeModelError(sessionResult.sessionId, parsed.data.eventId)
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to acknowledge model error'
            if (
                message.includes('concurrently')
                || message.includes('version')
                || message.includes('changed')
            ) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    app.post('/sessions/:id/model-error/bridge', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        // Bridge needs a live CLI RPC target; inactive → 409 session_inactive.
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'cursor') {
            return c.json({ error: 'Model error bridge is only supported for Cursor sessions' }, 400)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = BridgeModelErrorRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }

        try {
            const result = await engine.bridgeModelError(
                sessionResult.sessionId,
                parsed.data.eventId
            )
            if (!result.ok) {
                return c.json({ ok: false, reason: result.reason ?? 'not_bridgeable' }, 409)
            }
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to bridge model error'
            if (
                message.includes('not active')
                || message.includes('not transient')
                || message.includes('already bridged')
                || message.includes('already failed')
                || message.includes('changed')
                || message.includes('superseded')
                || message.includes('not bridgeable')
            ) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    app.post('/sessions/:id/model-error/auto-bridge-setting', async (c) => {
        // Owner-only — matches CLI create/get which force false for tenants.
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Model error auto-bridge is only available to the hub owner' }, 403)
        }

        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'cursor') {
            return c.json({ error: 'Model error auto-bridge is only supported for Cursor sessions' }, 400)
        }

        const body = await c.req.json().catch(() => null)
        if (!body || typeof body !== 'object' || typeof body.enabled !== 'boolean') {
            return c.json({ error: 'Invalid body' }, 400)
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, {
                autoBridgeTransientModelErrors: body.enabled
            })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply auto-bridge setting'
            return c.json({ error: message }, 409)
        }
    })

    app.post('/sessions/:id/migrate-to-acp', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        // Codex #34 P2 (round 13): `c.req.json().catch(() => ({}))` silently
        // converts malformed JSON into an empty object — which then passes
        // CursorMigrateToAcpRequestSchema (all fields optional) and runs
        // the migration with DESTRUCTIVE defaults (keepSource defaults to
        // remove-after-flip). An operator who intended `{"keepSource": true}`
        // but sent a truncated body would see the legacy store removed
        // anyway. Distinguish "no body at all" (defaults are fine) from
        // "malformed JSON" (reject with 400).
        const rawBody = await c.req.text()
        let body: unknown = {}
        if (rawBody.trim().length > 0) {
            try {
                body = JSON.parse(rawBody)
            } catch {
                return c.json({ error: 'Invalid JSON body' }, 400)
            }
        }
        const parsed = CursorMigrateToAcpRequestSchema.safeParse(body ?? {})
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }

        const namespace = c.get('namespace')
        const outcome = await engine.migrateLegacyCursorSession(
            sessionResult.sessionId,
            namespace,
            parsed.data
        )
        const status = outcome.ok ? 200
            : outcome.reason === 'already_acp' || outcome.reason === 'not_cursor_session' || outcome.reason === 'no_cursor_session_id' ? 409
                : outcome.reason === 'running_refused' ? 409
                    : outcome.reason === 'target_already_exists' ? 409
                        : outcome.reason === 'no_legacy_store_on_disk' ? 404
                            : 500
        return c.json(outcome, status)
    })

    app.post('/sessions/:id/codex/plan/implement', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const access = requireSessionFromParam(c, engine, { requireActive: true })
        if (access instanceof Response) return access
        if (access.session.metadata?.flavor !== 'codex' || !access.session.metadata.capabilities?.concurrentClients) {
            return c.json({ ok: false, code: 'unavailable', error: 'An active shared Codex session is required' }, 409)
        }
        const parsed = ImplementCodexPlanRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const result = await engine.implementCodexPlan(access.sessionId, c.get('namespace'), parsed.data.planId).catch(() => ({
            ok: false as const, code: 'indeterminate' as const,
            error: 'Plan implementation could not be confirmed. Reconnect and check the mode, queue and conversation before retrying.'
        }))
        const status = result.ok ? 200 : result.code === 'indeterminate' ? 503 : result.code === 'failed' ? 500 : 409
        return c.json(result, status)
    })

    app.post('/sessions/:id/clear', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const session = requireSessionFromParam(c, engine)
        if (session instanceof Response) return session
        if (!session.session.metadata?.capabilities?.concurrentClients) return c.json({ error: 'Shared session required' }, 409)
        let sessionId = session.sessionId
        const namespace = c.get('namespace')
        if (!session.session.active) {
            // All clients intercept /clear and /new. Resume here so they share
            // the normal Runner lifecycle instead of reimplementing it.
            const result = await engine.resumeSession(sessionId, namespace, { permissionMode: session.session.permissionMode })
            if (result.type === 'error') {
                const status = result.code === 'no_machine_online' ? 503
                    : result.code === 'access_denied' ? 403
                        : result.code === 'session_not_found' ? 404
                            : result.code === 'resume_unavailable' ? 409 : 500
                return c.json({ error: result.message, code: result.code }, status)
            }
            sessionId = result.sessionId
        }
        return c.json(await engine.clearConversation(sessionId, namespace))
    })

    app.post('/sessions/:id/switch', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        if (sessionResult.session.metadata?.capabilities?.concurrentClients) return c.json({ error: 'Shared sessions do not switch modes', code: 'control_mode_not_applicable' }, 409)
        await engine.switchSession(sessionResult.sessionId, 'remote')
        return c.json({ ok: true })
    })

    app.post('/sessions/:id/permission-mode', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SessionPermissionModeRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        const mode = parsed.data.mode

        const allowedModes = getPermissionModesForFlavor(flavor)
        if (allowedModes.length === 0) {
            return c.json({ error: 'Permission mode not supported for session flavor' }, 400)
        }

        if (!isPermissionModeAllowedForFlavor(mode, flavor)) {
            return c.json({ error: 'Invalid permission mode for session flavor' }, 400)
        }
        if (flavor === 'opencode' && mode === 'plan' && sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            return c.json({ error: 'OpenCode plan mode is only supported for remote sessions' }, 409)
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, { permissionMode: mode })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply permission mode'
            return c.json({ error: message }, 409)
        }
    })

    app.post('/sessions/:id/collaboration-mode', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'codex') {
            return c.json({ error: 'Collaboration mode is only supported for Codex sessions' }, 400)
        }
        if (sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            return c.json({ error: 'Collaboration mode can only be changed for remote Codex sessions' }, 409)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SessionCollaborationModeRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, { collaborationMode: parsed.data.mode })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply collaboration mode'
            return c.json({ error: message }, 409)
        }
    })

    app.post('/sessions/:id/copilot-agent-mode', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'copilot') {
            return c.json({ error: 'Copilot agent mode is only supported for Copilot sessions' }, 400)
        }
        if (sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            return c.json({ error: 'Copilot agent mode can only be changed for remote Copilot sessions' }, 409)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SessionCopilotAgentModeRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, { copilotAgentMode: parsed.data.mode })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply Copilot agent mode'
            return c.json({ error: message }, 409)
        }
    })

    app.post('/sessions/:id/model', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SessionModelRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (!supportsModelChange(flavor)) {
            return c.json({ error: 'Model selection is not supported for this session' }, 400)
        }

        if (sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            if (flavor === 'codex') {
                return c.json({ error: 'Model selection can only be changed for remote Codex sessions' }, 409)
            }
            if (flavor === 'cursor') {
                return c.json({ error: 'Model selection can only be changed for remote Cursor sessions' }, 409)
            }
            if (flavor === 'grok') {
                return c.json({ error: 'Model selection can only be changed for remote Grok sessions' }, 409)
            }
        }

        // Pi commits the model before setting its thinking level, so a failure
        // in between would leave half of the request applied.
        const { model, effort } = parsed.data
        if (effort !== undefined && !usesEffortWithModelChange(flavor)) {
            return c.json({ error: 'Effort can only be sent with a model change for Claude and Antigravity sessions' }, 400)
        }

        if (sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            if (flavor === 'claude') {
                return c.json({ error: 'Model selection can only be changed for remote Claude sessions' }, 409)
            }
            if (flavor === 'kimi') {
                return c.json({ error: 'Model selection can only be changed for remote Kimi sessions' }, 409)
            }
            if (flavor === 'opencode') {
                return c.json({ error: 'Model selection can only be changed for remote OpenCode sessions' }, 409)
            }
            if (flavor === 'copilot') {
                return c.json({ error: 'Model selection can only be changed for remote Copilot sessions' }, 409)
            }
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, effort === undefined ? { model } : { model, effort })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply model'
            return c.json({ error: message }, 409)
        }
    })

    app.post('/sessions/:id/model-reasoning-effort', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (!usesModelReasoningEffort(flavor)) {
            return c.json({ error: 'Model reasoning effort is only supported for Codex, OpenCode, and DSH sessions' }, 400)
        }
        if (sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            return c.json({ error: 'Model reasoning effort can only be changed for remote sessions' }, 409)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SessionModelReasoningEffortRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, {
                modelReasoningEffort: parsed.data.modelReasoningEffort
            })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply model reasoning effort'
            return c.json({ error: message }, 409)
        }
    })

    app.post('/sessions/:id/effort', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SessionEffortRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (!supportsEffort(flavor)) {
            return c.json({ error: 'Effort selection is not supported for this session type' }, 400)
        }
        if (sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            if (flavor === 'claude') {
                return c.json({ error: 'Effort can only be changed for remote Claude sessions' }, 409)
            }
            if (flavor === 'kimi') {
                return c.json({ error: 'Effort can only be changed for remote Kimi sessions' }, 409)
            }
            if (flavor === 'copilot') {
                return c.json({ error: 'Effort can only be changed for remote Copilot sessions' }, 409)
            }
            if (flavor === 'grok') {
                return c.json({ error: 'Effort can only be changed for remote Grok sessions' }, 409)
            }
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, { effort: parsed.data.effort })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply effort'
            return c.json({ error: message }, 409)
        }
    })

    app.post('/sessions/:id/service-tier', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'codex') {
            return c.json({ error: 'Fast mode is only supported for Codex sessions' }, 400)
        }
        if (sessionResult.session.agentState?.controlledByUser === true && !sessionResult.session.metadata?.capabilities?.concurrentClients) {
            return c.json({ error: 'Fast mode can only be changed for remote sessions' }, 409)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = SessionServiceTierRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        try {
            await engine.applySessionConfig(sessionResult.sessionId, {
                serviceTier: parsed.data.serviceTier
            })
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to apply service tier'
            return c.json({ error: message }, 409)
        }
    })

    app.patch('/sessions/:id', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = RenameSessionRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: name, titleLocked, or translateInput is required' }, 400)
        }

        try {
            if (parsed.data.translateInput !== undefined) {
                if (parsed.data.translateInput && !engine.isInputTranslationAvailable()) {
                    return c.json({ error: 'Input translation is not configured on this hub' }, 400)
                }
                await engine.setSessionTranslateInput(sessionResult.sessionId, parsed.data.translateInput)
            }
            if (parsed.data.name !== undefined || parsed.data.titleLocked !== undefined) {
                await engine.renameSession(sessionResult.sessionId, parsed.data.name, parsed.data.titleLocked)
            }
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to rename session'
            // Map concurrency/version errors to 409 conflict
            if (message.includes('concurrently') || message.includes('version')) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    app.post('/sessions/:id/title-suggestion', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        try {
            const title = await engine.suggestSessionTitle(sessionResult.sessionId)
            return c.json({ title })
        } catch (error) {
            if (error instanceof TitleSuggestionError) {
                return c.json({ error: error.message }, error.status)
            }
            return c.json({ error: 'Failed to generate a session title' }, 500)
        }
    })

    app.patch('/sessions/:id/summary', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = UpdateSessionSummaryRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: text is required' }, 400)
        }

        try {
            await engine.updateSessionSummary(sessionResult.sessionId, parsed.data.text, parsed.data.titleLocked)
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to update session summary'
            if (message.includes('concurrently') || message.includes('version')) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    app.put('/sessions/:id/pin', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) return sessionResult

        const body = await c.req.json().catch(() => null)
        const parsed = SetSessionPinnedRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: mode must be none, project, or global' }, 400)
        }

        engine.setSessionPinMode(sessionResult.sessionId, parsed.data.mode)
        return c.json({ ok: true })
    })

    // #1717: manual unblock. Reason is required by the schema — a dismissal
    // with no rationale is exactly what this endpoint exists to prevent.
    app.put('/sessions/:id/blocked-ack', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) return sessionResult

        const body = await c.req.json().catch(() => null)
        const parsed = SetSessionBlockedAckRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body: reason is required' }, 400)
        }

        let ack: ReturnType<typeof engine.acknowledgeSessionBlocked>
        try {
            ack = engine.acknowledgeSessionBlocked(
                sessionResult.sessionId,
                parsed.data.reason,
                parsed.data.observedAt,
                parsed.data.observedKey
            )
        } catch (error) {
            if (error instanceof BlockedAckMissingKeyError) {
                return c.json({ error: error.message }, 400)
            }
            throw error
        }
        if (!ack) {
            return c.json({ error: 'Failed to acknowledge' }, 500)
        }
        return c.json({ ok: true, blockedAck: ack })
    })

    app.delete('/sessions/:id', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        if (sessionResult.session.active) {
            return c.json({ code: 'session_active', error: 'Cannot delete active session. Archive it first.' }, 409)
        }

        // Attached jobs outlive active=false; CASCADE would erase the live meter and
        // leave supervisors PATCHing a deleted session (404 forever).
        const job = engine.getPrimaryAttachedJob(sessionResult.sessionId)
        if (job) {
            return c.json({
                code: 'attached_job_running', job, canClearStale: isAttachedJobStale(job),
                error: 'Cannot delete a session while an attached job is running. Complete or clear it first.'
            }, 409)
        }

        try {
            await engine.deleteSession(sessionResult.sessionId)
            return c.json({ ok: true })
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to delete session'
            // Map lifecycle conflicts to 409 (active race, or running attached job)
            if (message.includes('active') || message.includes('attached job')) {
                return c.json({ error: message }, 409)
            }
            return c.json({ error: message }, 500)
        }
    })

    /*
     * Scratchlist v2 (tiann/hapi#893).
     *
     * Operator-private notes attached to a session. All four routes use
     * the existing `requireSessionFromParam` guard so the same auth /
     * namespace check applies as every other session-scoped route -
     * scratchlist contents must NOT leak across namespaces, and a 403 /
     * 404 is returned for sessions the caller cannot access.
     *
     * SSE: every successful mutation emits a `session-updated` patch
     * carrying `scratchlistUpdatedAt` (handled in `SyncEngine`). The web
     * client uses that as a cache-invalidation token to refetch GET.
     */

    app.get('/sessions/:id/scratchlist/limits', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        return c.json({ limits: loadScratchlistAttachmentLimitsFromEnv() })
    })

    app.post('/sessions/:id/scratchlist/upload', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = UploadFileRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body' }, 400)
        }

        const namespace = c.get('namespace')
        const result = await engine.uploadScratchlistAttachment(
            sessionResult.sessionId,
            namespace,
            parsed.data.filename,
            parsed.data.content,
            parsed.data.mimeType
        )
        if (!result.success) {
            const status = result.code === 'scratchlist_attachment_too_large' ? 413 : 400
            return c.json({ success: false, error: result.error, code: result.code }, status)
        }
        return c.json({ success: true, attachment: result.attachment })
    })

    app.get('/sessions/:id/scratchlist/attachments/:attachmentId', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const attachmentId = c.req.param('attachmentId')
        if (!attachmentId) {
            return c.json({ error: 'Missing attachmentId' }, 400)
        }

        const entries = engine.listScratchlistEntries(sessionResult.sessionId)
        const match = entries
            .flatMap((entry) => entry.attachments)
            .find((att) => att.id === attachmentId)
        if (!match) {
            return c.json({ error: 'Attachment not found' }, 404)
        }

        const file = await engine.readScratchlistAttachment(match.path)
        if (!file) {
            return c.json({ error: 'Attachment file missing' }, 404)
        }
        return new Response(file.buffer, {
            headers: {
                'Content-Type': match.mimeType,
                // Defense in depth: metadata may predate resolve-time canonicalize.
                'Content-Disposition': `inline; filename="${match.filename.replace(/[\r\n\0"\\]/g, '_')}"`,
            },
        })
    })

    app.get('/sessions/:id/scratchlist', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const entries = engine.listScratchlistEntries(sessionResult.sessionId)
        return c.json({ entries })
    })

    app.post('/sessions/:id/scratchlist', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const body = await c.req.json().catch(() => null)
        const parsed = ScratchlistEntryCreateRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }

        // Idempotent-retry short-circuit (HAPI Bot, PR #896 review):
        // when the caller supplies an explicit entryId AND that id
        // already exists, return the canonical row with 200 BEFORE the
        // cap check fires. Otherwise a session sitting at the
        // 200-entry cap would 409 a duplicate POST that should be a
        // no-op - which is exactly the path the localStorage migration
        // retry uses after a partial failure.
        if (parsed.data.entryId) {
            const existing = engine.getScratchlistEntry(
                sessionResult.sessionId,
                parsed.data.entryId
            )
            if (existing) {
                return c.json({ entry: existing }, 200)
            }
        }

        // Server-side cap enforcement. Mirrors the web-side cap so a
        // malicious / runaway client can't drive the table without
        // bound. Bypassing the optimistic add path on the web client
        // (e.g. direct REST call) hits this guard. Bumped only with the
        // shared SCRATCHLIST_MAX_ENTRIES constant.
        const currentCount = engine.countScratchlistEntries(sessionResult.sessionId)
        if (currentCount >= SCRATCHLIST_MAX_ENTRIES) {
            return c.json({
                error: `Scratchlist is at its ${SCRATCHLIST_MAX_ENTRIES}-entry cap`,
                code: 'scratchlist_at_cap'
            }, 409)
        }

        const limits = loadScratchlistAttachmentLimitsFromEnv()
        const namespace = c.get('namespace')
        const checked = await engine.resolveScratchlistAttachmentsForSession(
            sessionResult.sessionId,
            namespace,
            parsed.data.attachments
        )
        if (!checked.ok) {
            return c.json({ error: checked.error, code: 'scratchlist_attachment_invalid' }, 400)
        }
        const diskBytes = await engine.sumScratchlistAttachmentBytesOnDisk(sessionResult.sessionId, namespace)
        const entryBytes = checked.attachments.reduce((sum, att) => sum + att.size, 0)
        // Files are already on disk from upload; don't double-count them.
        const sessionBytesBefore = Math.max(0, diskBytes - entryBytes)
        const attachmentValidation = validateScratchlistAttachmentsForWrite(
            checked.attachments,
            limits,
            sessionBytesBefore
        )
        if (!attachmentValidation.ok) {
            return c.json({ error: attachmentValidation.error, code: attachmentValidation.code }, 400)
        }

        const result = engine.createScratchlistEntry(
            sessionResult.sessionId,
            parsed.data.text.trim(),
            {
                entryId: parsed.data.entryId,
                createdAt: parsed.data.createdAt,
                attachments: checked.attachments,
            }
        )
        if (result.outcome === 'session-not-found') {
            return c.json({ error: 'Session not found' }, 404)
        }
        // `duplicate` (same entryId already exists) returns 200 with the
        // canonical row so the migration path can retry idempotently.
        // The web client treats 200-with-existing as success either way.
        return c.json({ entry: result.entry }, result.outcome === 'created' ? 201 : 200)
    })

    app.put('/sessions/:id/scratchlist/:entryId', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const entryId = c.req.param('entryId')
        if (!entryId) {
            return c.json({ error: 'Missing entryId' }, 400)
        }

        const body = await c.req.json().catch(() => null)
        const parsed = ScratchlistEntryUpdateRequestSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }

        const existing = engine.getScratchlistEntry(sessionResult.sessionId, entryId)
        if (!existing) {
            return c.json({ error: 'Scratchlist entry not found' }, 404)
        }

        const nextText = parsed.data.text !== undefined ? parsed.data.text.trim() : existing.text
        const namespace = c.get('namespace')
        let nextAttachments = existing.attachments
        if (parsed.data.attachments !== undefined) {
            const checked = await engine.resolveScratchlistAttachmentsForSession(
                sessionResult.sessionId,
                namespace,
                parsed.data.attachments
            )
            if (!checked.ok) {
                return c.json({ error: checked.error, code: 'scratchlist_attachment_invalid' }, 400)
            }
            nextAttachments = checked.attachments
        }
        if (nextText.trim().length === 0 && nextAttachments.length === 0) {
            return c.json({
                error: 'Scratchlist entry requires text or attachments',
                code: 'scratchlist_entry_empty',
            }, 400)
        }
        const limits = loadScratchlistAttachmentLimitsFromEnv()
        const diskBytes = await engine.sumScratchlistAttachmentBytesOnDisk(sessionResult.sessionId, namespace)
        const removedAttachments = existing.attachments.filter(
            (old) => !nextAttachments.some((next) => next.id === old.id)
        )
        const sessionBytesBefore = scratchlistSessionBytesBeforeForPut(
            diskBytes,
            nextAttachments,
            removedAttachments,
        )
        const attachmentValidation = validateScratchlistAttachmentsForWrite(
            nextAttachments,
            limits,
            sessionBytesBefore
        )
        if (!attachmentValidation.ok) {
            return c.json({ error: attachmentValidation.error, code: attachmentValidation.code }, 400)
        }

        const updated = engine.updateScratchlistEntry(
            sessionResult.sessionId,
            entryId,
            {
                text: nextText,
                attachments: nextAttachments,
            }
        )
        if (!updated) {
            return c.json({ error: 'Scratchlist entry not found' }, 404)
        }
        if (removedAttachments.length > 0) {
            const remainingIds = new Set(
                engine
                    .listScratchlistEntries(sessionResult.sessionId)
                    .flatMap((entry) => entry.attachments.map((att) => att.id))
            )
            const orphaned = removedAttachments.filter((att) => !remainingIds.has(att.id))
            if (orphaned.length > 0) {
                void import('../../scratchlistAttachments/storage').then(({ deleteScratchlistAttachmentFiles, getHapiHomeDir }) =>
                    deleteScratchlistAttachmentFiles(getHapiHomeDir(), orphaned)
                )
            }
        }
        return c.json({ entry: updated })
    })

    app.delete('/sessions/:id/scratchlist/attachments/:attachmentId', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const attachmentId = c.req.param('attachmentId')
        if (!attachmentId) {
            return c.json({ error: 'Missing attachmentId' }, 400)
        }

        const entries = engine.listScratchlistEntries(sessionResult.sessionId)
        const stillReferenced = entries.some((entry) =>
            entry.attachments.some((att) => att.id === attachmentId)
        )
        if (stillReferenced) {
            return c.json({
                error: 'Attachment is still referenced by a scratchlist entry',
                code: 'scratchlist_attachment_in_use',
            }, 409)
        }

        const removed = await engine.deleteScratchlistAttachmentById(
            sessionResult.sessionId,
            c.get('namespace'),
            attachmentId
        )
        if (!removed) {
            return c.json({ error: 'Attachment not found' }, 404)
        }
        return c.json({ ok: true })
    })

    app.delete('/sessions/:id/scratchlist/:entryId', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const entryId = c.req.param('entryId')
        if (!entryId) {
            return c.json({ error: 'Missing entryId' }, 400)
        }
        const removed = engine.deleteScratchlistEntry(sessionResult.sessionId, entryId)
        if (!removed) {
            return c.json({ error: 'Scratchlist entry not found' }, 404)
        }
        return c.json({ ok: true })
    })

    // tiann/hapi#1404 — session-attached long-running jobs (works while agent idle).
    const JOB_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

    function resolveJobOwnerSession(
        c: Context<WebAppEnv>,
        engine: SyncEngine
    ): { requestedSessionId: string; sessionId: string; session: Session } | Response {
        const rawId = c.req.param('id') ?? ''
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            // Session may already be deleted after merge — still try acceptor redirect.
            const namespace = c.get('namespace')
            const redirected = engine.resolveAttachedJobSessionId(rawId, namespace)
            if (redirected !== rawId) {
                const access = engine.resolveSessionAccess(redirected, namespace)
                if (access.ok) {
                    return {
                        requestedSessionId: rawId,
                        sessionId: access.sessionId,
                        session: access.session,
                    }
                }
            }
            return sessionResult
        }
        // requestedSessionId stays the raw URL id: the session lookup follows a
        // merged-away id to its survivor, but `<old id>/<job key>` remaps are
        // keyed by the id the supervisor still holds.
        const namespace = c.get('namespace')
        const ownerId = engine.resolveAttachedJobSessionId(sessionResult.sessionId, namespace)
        if (ownerId === sessionResult.sessionId) {
            return {
                requestedSessionId: rawId,
                sessionId: sessionResult.sessionId,
                session: sessionResult.session,
            }
        }
        const access = engine.resolveSessionAccess(ownerId, namespace)
        if (!access.ok) {
            return {
                requestedSessionId: rawId,
                sessionId: sessionResult.sessionId,
                session: sessionResult.session,
            }
        }
        return {
            requestedSessionId: rawId,
            sessionId: access.sessionId,
            session: access.session,
        }
    }

    function resolveJobKey(
        c: Context<WebAppEnv>,
        engine: SyncEngine,
        owner: { requestedSessionId: string; sessionId: string },
        jobKey: string
    ): string {
        return engine.resolveAttachedJobKey(
            owner.requestedSessionId,
            owner.sessionId,
            jobKey,
            c.get('namespace')
        )
    }

    app.get('/sessions/:id/jobs', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = resolveJobOwnerSession(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        // Same rule as the web amber meter: only a running job can go stale.
        const now = Date.now()
        const jobs = engine.listSessionJobs(sessionResult.sessionId).map((job) => ({
            ...job,
            stale: job.status === 'running' && isAttachedJobStale(job, now)
        }))
        return c.json({
            jobs,
            primary: engine.getPrimaryAttachedJob(sessionResult.sessionId),
            staleMs: ATTACHED_JOB_STALE_MS
        })
    })

    app.put('/sessions/:id/jobs/:jobKey', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const rawJobKey = c.req.param('jobKey')
        if (!rawJobKey || !JOB_KEY_RE.test(rawJobKey)) {
            return c.json({ error: 'Invalid jobKey (1-128 chars: alnum, . _ -)' }, 400)
        }
        // Parse body before owner/key resolution so a merge/clear that lands
        // during await cannot leave PUT writing to an emptied source row.
        const body = await c.req.json().catch(() => null)
        const parsed = AttachedJobUpsertSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }
        const sessionResult = resolveJobOwnerSession(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const jobKey = engine.resolveAttachedJobKeyForUpsert(
            sessionResult.requestedSessionId,
            sessionResult.sessionId,
            rawJobKey,
            c.get('namespace'),
            parsed.data.runId
        )
        const result = engine.upsertSessionJob(sessionResult.sessionId, jobKey, parsed.data)
        if (result.outcome === 'session-not-found') {
            return c.json({ error: 'Session not found' }, 404)
        }
        if (result.outcome === 'run-conflict') {
            return c.json({
                error: result.job
                    ? 'Job registration precondition failed (replaceFromRunId) — '
                        + 'key generation changed; do not reuse until the prior meter is settled'
                    : 'Job registration precondition failed (replaceFromRunId) — '
                        + 'key is absent; refresh the list and retry registration',
                ...(result.job ? { job: result.job } : {})
            }, 409)
        }
        return c.json({ job: result.job })
    })

    app.patch('/sessions/:id/jobs/:jobKey', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const rawJobKey = c.req.param('jobKey')
        if (!rawJobKey || !JOB_KEY_RE.test(rawJobKey)) {
            return c.json({ error: 'Invalid jobKey (1-128 chars: alnum, . _ -)' }, 400)
        }
        const body = await c.req.json().catch(() => null)
        const parsed = AttachedJobPatchSchema.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body', issues: parsed.error.issues }, 400)
        }
        const sessionResult = resolveJobOwnerSession(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const jobKey = resolveJobKey(c, engine, sessionResult, rawJobKey)
        const result = engine.patchSessionJob(sessionResult.sessionId, jobKey, parsed.data)
        if (result.outcome === 'not-found') {
            return c.json({ error: 'Job not found' }, 404)
        }
        if (result.outcome === 'run-mismatch') {
            return c.json({
                error: 'Job run mismatch: expectedRunId does not match the current run (key was reused).'
            }, 409)
        }
        return c.json({ job: result.job })
    })

    // Separate endpoint: an older hub must never interpret this as an unconditional clear.
    const jobObservation = AttachedJobSchema.pick({ startedAt: true, heartbeatAt: true, runId: true }).strict()
    app.post('/sessions/:id/jobs/:jobKey/clear-stale', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const observed = jobObservation.safeParse(await c.req.json().catch(() => null))
        if (!observed.success || !JOB_KEY_RE.test(c.req.param('jobKey'))) return c.json({ error: 'Invalid job observation' }, 400)
        const owner = resolveJobOwnerSession(c, engine)
        if (owner instanceof Response) return owner
        const key = resolveJobKey(c, engine, owner, c.req.param('jobKey'))
        // No await between the authoritative read and removal. The generation and
        // heartbeat must still match the exact record the operator confirmed.
        const job = engine.listSessionJobs(owner.sessionId).find(j => j.key === key)
        if (!job || job.status !== 'running' || !isAttachedJobStale(job)
            || job.runId !== observed.data.runId || job.startedAt !== observed.data.startedAt
            || job.heartbeatAt !== observed.data.heartbeatAt) {
            return c.json({ error: 'Job changed; check its current status.', code: 'job_changed' }, 409)
        }
        const result = engine.deleteSessionJob(owner.sessionId, key, job.runId)
        return result.outcome === 'deleted' ? c.json({ ok: true }) : c.json({ error: 'Job changed', code: 'job_changed' }, 409)
    })

    app.delete('/sessions/:id/jobs/:jobKey', (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }
        const sessionResult = resolveJobOwnerSession(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }
        const rawJobKey = c.req.param('jobKey')
        if (!rawJobKey || !JOB_KEY_RE.test(rawJobKey)) {
            return c.json({ error: 'Invalid jobKey (1-128 chars: alnum, . _ -)' }, 400)
        }
        const jobKey = resolveJobKey(c, engine, sessionResult, rawJobKey)
        const expectedRunIdRaw = c.req.query('expectedRunId')
        const expectedRunId = expectedRunIdRaw && expectedRunIdRaw.trim()
            ? expectedRunIdRaw.trim()
            : undefined
        const result = engine.deleteSessionJob(
            sessionResult.sessionId,
            jobKey,
            expectedRunId
        )
        if (result.outcome === 'not-found') {
            return c.json({ error: 'Job not found' }, 404)
        }
        if (result.outcome === 'run-mismatch') {
            return c.json({
                error: 'Job run mismatch: expectedRunId does not match the current run (key was reused).'
            }, 409)
        }
        return c.json({ ok: true })
    })

    app.get('/sessions/:id/slash-commands', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        // Session must exist but doesn't need to be active
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        // Get agent type from session metadata, default to 'claude'
        const agent = sessionResult.session.metadata?.flavor ?? 'claude'

        const metadataCommands = commandsFromMetadataSlashCommands(
            sessionResult.session.metadata?.slashCommands
        )

        try {
            const result = await engine.listSlashCommands(sessionResult.sessionId, agent)
            if (result.success && result.commands) {
                return c.json({
                    ...result,
                    commands: mergeSlashCommands(result.commands, metadataCommands)
                })
            }

            if (metadataCommands.length > 0) {
                return c.json({ success: true, commands: metadataCommands })
            }

            return c.json(result)
        } catch (error) {
            if (metadataCommands.length > 0) {
                return c.json({ success: true, commands: metadataCommands })
            }

            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list slash commands'
            })
        }
    })

    app.get('/sessions/:id/skills', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        // Session must exist but doesn't need to be active
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        try {
            const result = await engine.listSkills(
                sessionResult.sessionId,
                sessionResult.session.metadata?.flavor ?? 'claude'
            )
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list skills'
            })
        }
    })

    app.get('/sessions/:id/codex-models', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'codex') {
            return c.json({
                success: false,
                error: 'Codex models are only available for Codex sessions'
            }, 400)
        }

        try {
            const result = await engine.listCodexModelsForSession(sessionResult.sessionId)
            return c.json(result)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Codex models'
            }, 500)
        }
    })

    app.get('/sessions/:id/opencode-models', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'opencode') {
            return c.json({
                success: false,
                error: 'OpenCode models are only available for OpenCode sessions'
            }, 400)
        }

        try {
            const result = await engine.listOpencodeModelsForSession(sessionResult.sessionId)
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list OpenCode models'
            }, 500)
        }
    })

    app.get('/sessions/:id/opencode-reasoning-effort-options', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'opencode') {
            return c.json({
                success: false,
                error: 'OpenCode reasoning effort options are only available for OpenCode sessions'
            }, 400)
        }

        try {
            const result = await engine.listOpencodeReasoningEffortOptionsForSession(sessionResult.sessionId)
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list OpenCode reasoning effort options'
            }, 500)
        }
    })

    app.get('/sessions/:id/grok-models', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult
        if (sessionResult.session.metadata?.flavor !== 'grok') {
            return c.json({ success: false, error: 'Grok models are only available for Grok sessions' }, 400)
        }
        try {
            return c.json(await engine.listGrokModelsForSession(sessionResult.sessionId))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Grok models'
            }, 500)
        }
    })

    app.get('/sessions/:id/dsh-models', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult
        if (sessionResult.session.metadata?.flavor !== 'dsh') {
            return c.json({ success: false, error: 'DSH models are only available for DeepSeek Harness sessions' }, 400)
        }
        try {
            return c.json(await engine.listDshModelsForSession(sessionResult.sessionId))
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                return c.json({
                    success: false,
                    error: error.message,
                    code: RPC_TARGET_MISSING_ERROR_CODE
                }, 503)
            }
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list DSH models'
            }, 500)
        }
    })

    app.get('/sessions/:id/grok-reasoning-effort-options', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult
        if (sessionResult.session.metadata?.flavor !== 'grok') {
            return c.json({ success: false, error: 'Grok effort options are only available for Grok sessions' }, 400)
        }
        try {
            return c.json(await engine.listGrokReasoningEffortOptionsForSession(sessionResult.sessionId))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Grok effort options'
            }, 500)
        }
    })

    app.get('/sessions/:id/copilot-reasoning-effort-options', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult
        if (sessionResult.session.metadata?.flavor !== 'copilot') {
            return c.json({ success: false, error: 'Copilot effort options are only available for Copilot sessions' }, 400)
        }
        try {
            return c.json(await engine.listCopilotReasoningEffortOptionsForSession(sessionResult.sessionId))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Copilot effort options'
            }, 500)
        }
    })

    app.get('/sessions/:id/copilot-models', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult
        if (sessionResult.session.metadata?.flavor !== 'copilot') {
            return c.json({ success: false, error: 'Copilot models are only available for Copilot sessions' }, 400)
        }
        try {
            return c.json(await engine.listCopilotModelsForSession(sessionResult.sessionId))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Copilot models'
            }, 500)
        }
    })

    app.get('/sessions/:id/kimi-reasoning-effort-options', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult
        if (sessionResult.session.metadata?.flavor !== 'kimi') {
            return c.json({ success: false, error: 'Kimi effort options are only available for Kimi sessions' }, 400)
        }
        try {
            return c.json(await engine.listKimiReasoningEffortOptionsForSession(sessionResult.sessionId))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Kimi effort options'
            }, 500)
        }
    })

    app.get('/sessions/:id/kimi-models', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult
        if (sessionResult.session.metadata?.flavor !== 'kimi') {
            return c.json({ success: false, error: 'Kimi models are only available for Kimi sessions' }, 400)
        }
        try {
            return c.json(await engine.listKimiModelsForSession(sessionResult.sessionId))
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Kimi models'
            }, 500)
        }
    })

    app.get('/sessions/:id/cursor-models', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) {
            return engine
        }

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) {
            return sessionResult
        }

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'cursor') {
            return c.json({
                success: false,
                error: 'Cursor models are only available for Cursor sessions'
            }, 400)
        }

        try {
            const result = await engine.listCursorModelsForSession(sessionResult.sessionId)
            return c.json(result)
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Failed to list Cursor models'
            }, 500)
        }
    })

    // Helper: guard + flavor check + error handling for Pi session endpoints
    async function withPiSession(
        c: Context<WebAppEnv>,
        handler: (ctx: { sessionId: string; engine: SyncEngine }) => Promise<Response>
    ): Promise<Response> {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine

        const sessionResult = requireSessionFromParam(c, engine, { requireActive: true })
        if (sessionResult instanceof Response) return sessionResult

        const flavor = sessionResult.session.metadata?.flavor ?? 'claude'
        if (flavor !== 'pi') {
            return c.json({ success: false, error: 'Not a Pi session' }, 400)
        }

        try {
            return await handler({ sessionId: sessionResult.sessionId, engine })
        } catch (error) {
            return c.json({
                success: false,
                error: error instanceof Error ? error.message : 'Internal error'
            }, 500)
        }
    }

    // --- Pi models ---
    app.get('/sessions/:id/pi-models', (c) =>
        withPiSession(c, async ({ sessionId, engine }) =>
            c.json(await engine.listPiModelsForSession(sessionId))
        )
    )

    return app
}
