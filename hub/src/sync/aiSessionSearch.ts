import {
    AI_SEARCH_AGENTS,
    AI_SEARCH_CLI_AGENTS,
    AI_SEARCH_DEFAULT_LIMIT,
    AI_SEARCH_DEFAULT_TIMEOUT_MS,
    AI_SEARCH_PROVIDER_AGENT,
    MACHINE_CAPABILITIES,
    buildAiSearchPrompt,
    extractAiSearchKeywords,
    normalizeAiSearchModel,
    normalizeAiSearchModels,
    parseAiSearchModelResponse,
    toSessionSummaryMetadata,
    type AiSearchAgent,
    type AiSearchAgentSetting,
    type AiSearchAgentStatus,
    type AiSearchAgentsResponse,
    type AiSearchCliAgent,
    type AiSearchModels,
    type AiSessionSearchCandidateMatch,
    type AiSessionSearchCandidateSession
} from '@hapi/protocol'
import type { MessageContentSearchMatch } from '../store/messageContentSearch'
import type { Machine, Session } from './syncEngine'
import { normalizeSessionSearchQuery, scoreSessionSearchMatch } from '../web/routes/sessionSearchMatch'
import {
    chatCompletionsUrl,
    extractProviderText,
    readTitleProviderConfig,
    type OpenAICompatibleTitleProviderConfig,
    type TitleProviderEnvironment
} from './titleSuggestion'

export type AiSearchProviderConfig = OpenAICompatibleTitleProviderConfig & {
    reasoningEffort?: string
    /** True when no dedicated search provider is set and the title provider is reused. */
    usesTitleProvider?: boolean
}

type AiSearchProviderFetch = (
    input: string | URL | Request,
    init?: RequestInit
) => Promise<Response>

/**
 * Read optional OpenAI-compatible text-only inference configuration for AI
 * session search. Dedicated `HAPI_AI_SEARCH_PROVIDER_*` settings win;
 * otherwise reuse `HAPI_TITLE_PROVIDER_*` so hubs with one endpoint need no
 * extra env vars.
 */
export function readAiSearchProviderConfig(
    env: TitleProviderEnvironment = process.env
): AiSearchProviderConfig | null {
    const dedicated = readTitleProviderConfig({
        HAPI_TITLE_PROVIDER_BASE_URL: env.HAPI_AI_SEARCH_PROVIDER_BASE_URL,
        HAPI_TITLE_PROVIDER_API_KEY: env.HAPI_AI_SEARCH_PROVIDER_API_KEY,
        HAPI_TITLE_PROVIDER_MODEL: env.HAPI_AI_SEARCH_PROVIDER_MODEL
    })
    const config = dedicated ?? readTitleProviderConfig(env)
    if (!config) return null
    const timeoutRaw = Number(env.HAPI_AI_SEARCH_PROVIDER_TIMEOUT_MS)
    const reasoningEffort = env.HAPI_AI_SEARCH_PROVIDER_REASONING_EFFORT?.trim()
    return {
        ...config,
        timeoutMs: Number.isSafeInteger(timeoutRaw) && timeoutRaw > 0
            ? timeoutRaw
            : AI_SEARCH_DEFAULT_TIMEOUT_MS,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(dedicated ? {} : { usesTitleProvider: true })
    }
}

export async function runAiSearchViaProvider(
    config: AiSearchProviderConfig,
    prompt: string,
    options: {
        model?: string
        timeoutMs?: number
        signal?: AbortSignal
        fetchImpl?: AiSearchProviderFetch
    } = {}
): Promise<{
    ok: boolean
    text?: string
    error?: string
    code?: 'unavailable' | 'timeout' | 'failed'
}> {
    const fetchImpl = options.fetchImpl ?? fetch
    const timeoutMs = options.timeoutMs ?? config.timeoutMs ?? AI_SEARCH_DEFAULT_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
        const response = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${config.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: normalizeAiSearchModel(options.model) ?? config.model,
                ...(config.reasoningEffort
                    ? { reasoning_effort: config.reasoningEffort }
                    : { temperature: 0 }),
                messages: [
                    {
                        role: 'system',
                        content: 'You are a single-turn history session search ranker. Return only strictly valid JSON with no tools and no markdown fences.'
                    },
                    { role: 'user', content: prompt }
                ]
            }),
            signal: controller.signal
        })
        const body: unknown = await response.json().catch(() => null)
        if (!response.ok) {
            return {
                ok: false,
                code: 'failed',
                error: `AI search provider returned HTTP ${response.status}`
            }
        }
        const text = extractProviderText(body)
        if (!text) {
            return {
                ok: false,
                code: 'failed',
                error: 'AI search provider returned no text'
            }
        }
        return { ok: true, text }
    } catch (error) {
        if (controller.signal.aborted && !options.signal?.aborted) {
            return {
                ok: false,
                code: 'timeout',
                error: `AI search provider timed out after ${Math.round(timeoutMs / 1000)}s`
            }
        }
        return {
            ok: false,
            code: 'failed',
            error: error instanceof Error ? error.message : 'AI search provider request failed'
        }
    } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
    }
}

const MAX_CANDIDATE_SESSIONS = 180
const MAX_CONTENT_MATCHES = 60
const PER_KEYWORD_CONTENT_LIMIT = 20

export type AiSessionSearchErrorCode =
    | 'unavailable'
    | 'timeout'
    | 'failed'

export class AiSessionSearchError extends Error {
    constructor(
        readonly code: AiSessionSearchErrorCode,
        message: string,
        readonly status: 502 | 503 | 504
    ) {
        super(message)
        this.name = 'AiSessionSearchError'
    }
}

export type AiSearchEngineLike = {
    getMachinesByNamespace(namespace: string): Machine[]
    getSessionsByNamespace(namespace: string): Session[]
    searchSessionContent(
        query: string,
        namespace: string,
        limit: number,
        sessionIds?: readonly string[]
    ): MessageContentSearchMatch[]
    getAgentAvailability(machineId: string): Promise<{
        agents: Array<{ agent: string; available: boolean; reason?: string }>
    }>
    runAiSearchPrompt(
        machineId: string,
        request: { agent: AiSearchCliAgent; model?: string; prompt: string; timeoutMs?: number },
        timeoutMs?: number,
        signal?: AbortSignal
    ): Promise<{
        ok: boolean
        text?: string
        error?: string
        code?: 'unavailable' | 'timeout' | 'failed'
    }>
}

function getSessionProjectBasename(pathValue: string | null | undefined): string | undefined {
    if (!pathValue) return undefined
    const trimmed = pathValue.replace(/[\\/]+$/, '')
    if (!trimmed) return undefined
    const parts = trimmed.split(/[\\/]/)
    return parts[parts.length - 1] || trimmed
}

function formatCompactDate(ts: number): string {
    if (!Number.isFinite(ts) || ts <= 0) return ''
    return new Date(ts).toISOString().slice(0, 10)
}

function getSessionDisplayTitle(session: Session): string {
    const meta = toSessionSummaryMetadata(session.metadata)
    return (meta?.name || meta?.summary?.text || meta?.promptTitle || session.id).trim()
}

function hasCapability(machine: Machine, capability: string): boolean {
    return machine.metadata?.capabilities?.includes(capability) === true
}

export async function resolveAiSearchAgents(
    engine: AiSearchEngineLike,
    namespace: string,
    configuredAgent: AiSearchAgentSetting = 'auto',
    configuredModels: AiSearchModels = {},
    options: {
        env?: TitleProviderEnvironment
        providerConfig?: AiSearchProviderConfig | null
    } = {}
): Promise<AiSearchAgentsResponse> {
    const models = normalizeAiSearchModels(configuredModels)
    const providerConfig = options.providerConfig === undefined
        ? readAiSearchProviderConfig(options.env)
        : options.providerConfig
    const machines = engine.getMachinesByNamespace(namespace)
        .filter((machine) =>
            machine.active
            && hasCapability(machine, MACHINE_CAPABILITIES.AiSessionSearch)
            && hasCapability(machine, MACHINE_CAPABILITIES.AgentAvailability)
        )
        .sort((a, b) => (b.activeAt ?? b.updatedAt ?? 0) - (a.activeAt ?? a.updatedAt ?? 0))

    const statusByAgent = new Map<AiSearchAgent, AiSearchAgentStatus>()
    statusByAgent.set(AI_SEARCH_PROVIDER_AGENT, providerConfig
        ? {
            agent: AI_SEARCH_PROVIDER_AGENT,
            available: true,
            model: models.provider ?? providerConfig.model,
            ...(providerConfig.usesTitleProvider ? { usesTitleProvider: true } : {})
        }
        : {
            agent: AI_SEARCH_PROVIDER_AGENT,
            available: false,
            reason: 'not_configured'
        })
    for (const agent of AI_SEARCH_CLI_AGENTS) {
        statusByAgent.set(agent, {
            agent,
            available: false,
            ...(models[agent] ? { model: models[agent] } : {}),
            reason: machines.length === 0 ? 'no_capable_runner' : 'not_found'
        })
    }

    for (const machine of machines) {
        let availability: { agents: Array<{ agent: string; available: boolean; reason?: string }> }
        try {
            availability = await engine.getAgentAvailability(machine.id)
        } catch {
            continue
        }
        for (const agent of AI_SEARCH_CLI_AGENTS) {
            const current = statusByAgent.get(agent)
            if (current?.available) continue
            const entry = availability.agents.find((item) => item.agent === agent)
            if (entry?.available) {
                statusByAgent.set(agent, {
                    agent,
                    available: true,
                    machineId: machine.id,
                    ...(models[agent] ? { model: models[agent] } : {})
                })
            } else if (entry?.reason && current && !current.available) {
                statusByAgent.set(agent, {
                    agent,
                    available: false,
                    ...(models[agent] ? { model: models[agent] } : {}),
                    reason: entry.reason
                })
            }
        }
        if (AI_SEARCH_CLI_AGENTS.every((agent) => statusByAgent.get(agent)?.available)) {
            break
        }
    }

    const agents = AI_SEARCH_AGENTS.map((agent) => statusByAgent.get(agent)!)
    const firstAvailable = agents.find((entry) => entry.available)?.agent ?? null
    const resolvedAgent = configuredAgent === 'auto'
        ? firstAvailable
        : (statusByAgent.get(configuredAgent)?.available ? configuredAgent : null)
    const resolvedModel = resolvedAgent
        ? (resolvedAgent === AI_SEARCH_PROVIDER_AGENT
            ? (models.provider ?? providerConfig?.model ?? null)
            : (models[resolvedAgent] ?? null))
        : null

    return {
        configuredAgent,
        resolvedAgent,
        resolvedModel,
        models,
        agents
    }
}

export function buildAiSearchCandidates(
    engine: Pick<AiSearchEngineLike, 'searchSessionContent'>,
    namespace: string,
    sessions: readonly Session[],
    query: string,
    scopedSessionIds?: readonly string[]
): {
    keywords: string[]
    candidateSessions: AiSessionSearchCandidateSession[]
    contentMatches: AiSessionSearchCandidateMatch[]
    matchesByKey: Map<string, MessageContentSearchMatch>
    bestMatchBySessionId: Map<string, MessageContentSearchMatch>
    allowedSessionIds: Set<string>
    allowedMessageIdsBySession: Map<string, Set<string>>
} {
    const scopeSet = scopedSessionIds ? new Set(scopedSessionIds) : null
    const scopedSessions = scopeSet
        ? sessions.filter((session) => scopeSet.has(session.id))
        : sessions

    const keywords = extractAiSearchKeywords(query)
    const normalizedTerms = keywords
        .map((term) => normalizeSessionSearchQuery(term))
        .filter(Boolean)

    // 1. Gather FTS5 message-content matches across extracted keywords.
    const matchesByKey = new Map<string, MessageContentSearchMatch>()
    const bestMatchBySessionId = new Map<string, MessageContentSearchMatch>()
    const contentHitSessionIds = new Set<string>()
    for (const term of keywords) {
        if (Array.from(term).length < 2) continue
        const hits = engine.searchSessionContent(
            term,
            namespace,
            PER_KEYWORD_CONTENT_LIMIT,
            scopedSessionIds
        )
        for (const hit of hits) {
            contentHitSessionIds.add(hit.sessionId)
            const key = `${hit.sessionId}:${hit.messageId}`
            if (!matchesByKey.has(key) && matchesByKey.size < MAX_CONTENT_MATCHES) {
                matchesByKey.set(key, hit)
            }
            if (!bestMatchBySessionId.has(hit.sessionId)) {
                bestMatchBySessionId.set(hit.sessionId, hit)
            }
        }
        if (matchesByKey.size >= MAX_CONTENT_MATCHES) break
    }

    // 2. Score metadata relevance across all scoped sessions so quiet/aged sessions
    //    matching any keyword are included ahead of unrelated recent sessions.
    const rankedSessions = [...scopedSessions].map((session) => {
        let metaScore = 0
        for (const term of normalizedTerms) {
            metaScore += scoreSessionSearchMatch(session, term)
        }
        const hasContentHit = contentHitSessionIds.has(session.id)
        return { session, metaScore, hasContentHit }
    })

    rankedSessions.sort((a, b) => {
        const aRelevant = (a.metaScore > 0 ? 2 : 0) + (a.hasContentHit ? 1 : 0)
        const bRelevant = (b.metaScore > 0 ? 2 : 0) + (b.hasContentHit ? 1 : 0)
        if (bRelevant !== aRelevant) return bRelevant - aRelevant
        if (b.metaScore !== a.metaScore) return b.metaScore - a.metaScore
        return (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0)
    })

    const selectedSessions = rankedSessions.slice(0, MAX_CANDIDATE_SESSIONS).map((row) => row.session)
    const allowedSessionIds = new Set(selectedSessions.map((session) => session.id))
    const contentMatches: AiSessionSearchCandidateMatch[] = []
    const allowedMessageIdsBySession = new Map<string, Set<string>>()

    for (const hit of matchesByKey.values()) {
        allowedSessionIds.add(hit.sessionId)
        let messageSet = allowedMessageIdsBySession.get(hit.sessionId)
        if (!messageSet) {
            messageSet = new Set()
            allowedMessageIdsBySession.set(hit.sessionId, messageSet)
        }
        messageSet.add(hit.messageId)
        contentMatches.push({
            sessionId: hit.sessionId,
            messageId: hit.messageId,
            role: hit.role,
            snippet: hit.snippet
        })
    }

    const candidateSessions: AiSessionSearchCandidateSession[] = selectedSessions.map((session) => {
        const meta = toSessionSummaryMetadata(session.metadata)
        const title = getSessionDisplayTitle(session)
        const summaryText = meta?.summary?.text?.trim()
        return {
            id: session.id,
            title,
            ...(summaryText && summaryText !== title ? { summary: summaryText } : {}),
            ...(meta?.flavor ? { flavor: meta.flavor } : {}),
            ...(getSessionProjectBasename(meta?.path) ? { project: getSessionProjectBasename(meta?.path) } : {}),
            updatedAt: formatCompactDate(session.updatedAt),
            active: session.active
        }
    })

    return {
        keywords,
        candidateSessions,
        contentMatches,
        matchesByKey,
        bestMatchBySessionId,
        allowedSessionIds,
        allowedMessageIdsBySession
    }
}

export async function runAiSessionSearch(
    engine: AiSearchEngineLike,
    options: {
        namespace: string
        query: string
        limit?: number
        sessionIds?: readonly string[]
        configuredAgent?: AiSearchAgentSetting
        configuredModels?: AiSearchModels
        model?: string
        timeoutMs?: number
        signal?: AbortSignal
        env?: TitleProviderEnvironment
        providerConfig?: AiSearchProviderConfig | null
        providerFetch?: AiSearchProviderFetch
    }
): Promise<{
    query: string
    agent: AiSearchAgent
    model: string | null
    machineId: string
    keywords: string[]
    candidateCount: number
    contentMatchCount: number
    results: Array<{
        session: Session
        score: number
        reason: string
        match: MessageContentSearchMatch | null
    }>
}> {
    const query = options.query.trim()
    const limit = options.limit ?? AI_SEARCH_DEFAULT_LIMIT
    const configuredAgent = options.configuredAgent ?? 'auto'
    const configuredModels = normalizeAiSearchModels(options.configuredModels)
    const providerConfig = options.providerConfig === undefined
        ? readAiSearchProviderConfig(options.env)
        : options.providerConfig
    const availability = await resolveAiSearchAgents(
        engine,
        options.namespace,
        configuredAgent,
        configuredModels,
        { env: options.env, providerConfig }
    )
    const targetAgent = availability.resolvedAgent
    const targetEntry = targetAgent
        ? availability.agents.find((entry) => entry.agent === targetAgent)
        : undefined
    const targetModel = targetAgent
        ? (normalizeAiSearchModel(options.model)
            ?? configuredModels[targetAgent]
            ?? (targetAgent === AI_SEARCH_PROVIDER_AGENT ? providerConfig?.model : undefined))
        : undefined
    const targetMachineId = targetAgent === AI_SEARCH_PROVIDER_AGENT
        ? 'hub'
        : targetEntry?.machineId

    if (!targetAgent || !targetMachineId || (targetAgent === AI_SEARCH_PROVIDER_AGENT && !providerConfig)) {
        const detail = configuredAgent === 'auto'
            ? `No text-only hub provider or zero-tool CLI agent (${AI_SEARCH_CLI_AGENTS.join(', ')}) is available for AI search`
            : `Configured AI search ranker "${configuredAgent}" is not available`
        throw new AiSessionSearchError('unavailable', detail, 503)
    }

    const allSessions = engine.getSessionsByNamespace(options.namespace)
    const sessionsById = new Map(allSessions.map((session) => [session.id, session]))
    const scopedSessionIds = options.sessionIds === undefined
        ? undefined
        : [...new Set(options.sessionIds.map((id) => id.trim()).filter((id) => sessionsById.has(id)))]

    if (scopedSessionIds && scopedSessionIds.length === 0) {
        return {
            query,
            agent: targetAgent,
            model: targetModel ?? null,
            machineId: targetMachineId,
            keywords: extractAiSearchKeywords(query),
            candidateCount: 0,
            contentMatchCount: 0,
            results: []
        }
    }

    const candidates = buildAiSearchCandidates(
        engine,
        options.namespace,
        allSessions,
        query,
        scopedSessionIds
    )

    if (candidates.candidateSessions.length === 0 && candidates.contentMatches.length === 0) {
        return {
            query,
            agent: targetAgent,
            model: targetModel ?? null,
            machineId: targetMachineId,
            keywords: candidates.keywords,
            candidateCount: 0,
            contentMatchCount: 0,
            results: []
        }
    }

    const prompt = buildAiSearchPrompt({
        query,
        limit,
        sessions: candidates.candidateSessions,
        contentMatches: candidates.contentMatches
    })
    const timeoutMs = options.timeoutMs ?? AI_SEARCH_DEFAULT_TIMEOUT_MS
    const rpcResult = targetAgent === AI_SEARCH_PROVIDER_AGENT
        ? await runAiSearchViaProvider(providerConfig!, prompt, {
            model: targetModel,
            // Unset lets HAPI_AI_SEARCH_PROVIDER_TIMEOUT_MS take effect.
            timeoutMs: options.timeoutMs,
            signal: options.signal,
            fetchImpl: options.providerFetch
        })
        : await engine.runAiSearchPrompt(
            targetMachineId,
            {
                agent: targetAgent,
                ...(targetModel ? { model: targetModel } : {}),
                prompt,
                timeoutMs
            },
            timeoutMs + 5_000,
            options.signal
        )

    if (!rpcResult.ok || !rpcResult.text) {
        const code = rpcResult.code ?? 'failed'
        const status = code === 'unavailable' ? 503 : code === 'timeout' ? 504 : 502
        throw new AiSessionSearchError(
            code,
            rpcResult.error || `AI search agent "${targetAgent}" failed`,
            status
        )
    }

    const parsed = parseAiSearchModelResponse(
        rpcResult.text,
        candidates.allowedSessionIds,
        candidates.allowedMessageIdsBySession,
        limit
    )
    if (parsed === null) {
        const preview = rpcResult.text.replace(/\s+/g, ' ').trim().slice(0, 200)
        throw new AiSessionSearchError(
            'failed',
            preview
                ? `AI search agent "${targetAgent}" returned invalid JSON: ${preview}`
                : `AI search agent "${targetAgent}" returned invalid JSON`,
            502
        )
    }

    const results = parsed.flatMap((entry) => {
        const session = sessionsById.get(entry.sessionId)
        if (!session) return []
        const exactMatch = entry.messageId
            ? candidates.matchesByKey.get(`${entry.sessionId}:${entry.messageId}`) ?? null
            : null
        const fallbackMatch = candidates.bestMatchBySessionId.get(entry.sessionId) ?? null
        return [{
            session,
            score: entry.score,
            reason: entry.reason,
            match: exactMatch ?? fallbackMatch
        }]
    })

    return {
        query,
        agent: targetAgent,
        model: targetModel ?? null,
        machineId: targetMachineId,
        keywords: candidates.keywords,
        candidateCount: candidates.candidateSessions.length,
        contentMatchCount: candidates.contentMatches.length,
        results
    }
}
