import { createHash } from 'node:crypto'
import {
    AI_SEARCH_AGENTS,
    AI_SEARCH_CLI_AGENTS,
    AI_SEARCH_DEFAULT_LIMIT,
    AI_SEARCH_RUNNER_GRACE_MS,
    AI_SEARCH_DEFAULT_TIMEOUT_MS,
    AI_SEARCH_MACHINE_UNAVAILABLE,
    AI_SEARCH_PROVIDER_MAX_TIMEOUT_MS,
    AI_SEARCH_PROVIDER_MISCONFIGURED,
    AI_SEARCH_PROVIDER_AGENT,
    MACHINE_CAPABILITIES,
    packAiSearchPrompt,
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
    type AiSearchExpectedRanker,
    type AiSearchModels,
    type AiSessionSearchCandidateMatch,
    type AiSessionSearchCandidateSession
} from '@hapi/protocol'
import { MAX_CONTENT_SEARCH_SESSION_SCOPE_BYTES, type MessageContentSearchMatch } from '../store/messageContentSearch'
import { RpcTargetMissingError } from './rpcGateway'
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
 * session search. Dedicated `HAPI_AI_SEARCH_PROVIDER_*` settings win; with
 * none of them set, reuse `HAPI_TITLE_PROVIDER_*` so hubs with one endpoint
 * need no extra env vars. A partial or malformed dedicated connection is
 * `'invalid'`: falling back would send history somewhere the operator did not
 * choose.
 */
export function readAiSearchProviderConfig(
    env: TitleProviderEnvironment = process.env
): AiSearchProviderConfig | 'invalid' | null {
    const connection = {
        HAPI_TITLE_PROVIDER_BASE_URL: env.HAPI_AI_SEARCH_PROVIDER_BASE_URL,
        HAPI_TITLE_PROVIDER_API_KEY: env.HAPI_AI_SEARCH_PROVIDER_API_KEY,
        HAPI_TITLE_PROVIDER_MODEL: env.HAPI_AI_SEARCH_PROVIDER_MODEL
    }
    const dedicated = readTitleProviderConfig(connection)
    if (!dedicated && Object.values(connection).some((value) => value?.trim())) return 'invalid'
    const config = dedicated ?? readTitleProviderConfig(env)
    if (!config) return null
    const timeoutRaw = Number(env.HAPI_AI_SEARCH_PROVIDER_TIMEOUT_MS)
    const reasoningEffort = env.HAPI_AI_SEARCH_PROVIDER_REASONING_EFFORT?.trim()
    return {
        ...config,
        timeoutMs: Number.isSafeInteger(timeoutRaw) && timeoutRaw > 0
            ? Math.min(timeoutRaw, AI_SEARCH_PROVIDER_MAX_TIMEOUT_MS)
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
    if (options.signal?.aborted) {
        return { ok: false, code: 'failed', error: 'AI search was canceled' }
    }
    const fetchImpl = options.fetchImpl ?? fetch
    const timeoutMs = options.timeoutMs ?? config.timeoutMs ?? AI_SEARCH_DEFAULT_TIMEOUT_MS
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
        const response = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
            method: 'POST',
            // A redirect could carry the prompt to a host the user never saw.
            redirect: 'manual',
            headers: {
                'Authorization': `Bearer ${config.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: normalizeAiSearchModel(options.model) ?? config.model,
                // No temperature: reasoning models reject any but their own.
                ...(config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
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
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
            return {
                ok: false,
                code: 'failed',
                error: 'AI search provider redirected the request. Set its base URL to the final address.'
            }
        }
        const body: unknown = await response.json().catch((error: unknown) => {
            // The deadline or a cancel also ends a stalled body.
            if (controller.signal.aborted) throw error
            return null
        })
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
    | 'ranker_changed'
    | 'settings_unreadable'
    | 'unavailable'
    | 'timeout'
    | 'failed'

export class AiSessionSearchError extends Error {
    constructor(
        readonly code: AiSessionSearchErrorCode,
        message: string,
        readonly status: 409 | 502 | 503 | 504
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
    hasSessionMessage(sessionId: string, messageId: string): boolean
    getAgentAvailability(machineId: string): Promise<{
        agents: Array<{ agent: string; available: boolean; reason?: string }>
    }>
    runAiSearchPrompt(
        namespace: string,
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

/** Identify a provider endpoint without exposing URL credentials or its key. */
function describeProviderEndpoint(baseUrl: string): { endpointId: string; endpointHost?: string } {
    let identity = baseUrl
    let endpointHost: string | undefined
    try {
        const url = new URL(baseUrl)
        identity = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
        endpointHost = url.host
    } catch {
        // An unparseable URL still gets an identity; the request itself fails.
    }
    return {
        endpointId: createHash('sha256').update(identity).digest('hex').slice(0, 16),
        ...(endpointHost ? { endpointHost } : {})
    }
}

export async function resolveAiSearchAgents(
    engine: AiSearchEngineLike,
    namespace: string,
    configuredAgent: AiSearchAgentSetting = 'auto',
    configuredModels: AiSearchModels = {},
    options: {
        env?: TitleProviderEnvironment
        providerConfig?: AiSearchProviderConfig | 'invalid' | null
        /** The only machine whose CLIs may rank. Never replaced by another when offline. */
        configuredMachineId?: string
        /** Tried first, so a disclosed runner is kept while it can still rank. */
        preferredMachineId?: string
        /** Resolve only the ranker a search would use, probing no more than that needs. */
        rankerOnly?: boolean
    } = {}
): Promise<AiSearchAgentsResponse> {
    const models = normalizeAiSearchModels(configuredModels)
    const providerSetting = options.providerConfig === undefined
        ? readAiSearchProviderConfig(options.env)
        : options.providerConfig
    const providerConfig = providerSetting === 'invalid' ? null : providerSetting
    const { configuredMachineId } = options
    const capableMachines = engine.getMachinesByNamespace(namespace)
        .filter((machine) =>
            machine.active
            && hasCapability(machine, MACHINE_CAPABILITIES.AiSessionSearch)
            && hasCapability(machine, MACHINE_CAPABILITIES.AgentAvailability)
        )
        .sort((a, b) =>
            Number(b.id === options.preferredMachineId) - Number(a.id === options.preferredMachineId)
            || (b.activeAt ?? b.updatedAt ?? 0) - (a.activeAt ?? a.updatedAt ?? 0)
        )
    const mayRank = (machine: Machine) => !configuredMachineId || machine.id === configuredMachineId
    // Settings also lists the machines the owner could switch to.
    const machines = options.rankerOnly ? capableMachines.filter(mayRank) : capableMachines

    const statusByAgent = new Map<AiSearchAgent, AiSearchAgentStatus>()
    statusByAgent.set(AI_SEARCH_PROVIDER_AGENT, providerConfig
        ? {
            agent: AI_SEARCH_PROVIDER_AGENT,
            available: true,
            model: models.provider ?? providerConfig.model,
            ...(providerConfig.usesTitleProvider ? { usesTitleProvider: true } : {}),
            ...describeProviderEndpoint(providerConfig.baseUrl)
        }
        : {
            agent: AI_SEARCH_PROVIDER_AGENT,
            available: false,
            reason: providerSetting === 'invalid' ? AI_SEARCH_PROVIDER_MISCONFIGURED : 'not_configured'
        })
    for (const agent of AI_SEARCH_CLI_AGENTS) {
        statusByAgent.set(agent, {
            agent,
            available: false,
            ...(models[agent] ? { model: models[agent] } : {}),
            reason: machines.some(mayRank)
                ? 'not_found'
                : configuredMachineId ? AI_SEARCH_MACHINE_UNAVAILABLE : 'no_capable_runner'
        })
    }

    // Auto takes the provider if there is one, then the first available CLI. A
    // broken provider stops there, since a CLI may send history elsewhere.
    const preferredAgent = configuredAgent !== 'auto'
        ? configuredAgent
        : providerSetting ? AI_SEARCH_PROVIDER_AGENT : AI_SEARCH_CLI_AGENTS[0]
    const isSettled = () => options.rankerOnly === true
        && (preferredAgent === AI_SEARCH_PROVIDER_AGENT || statusByAgent.get(preferredAgent)?.available === true)
    const machineRankers: NonNullable<AiSearchAgentsResponse['machines']> = []

    // Probed together so several unresponsive runners cost one timeout.
    const probes = isSettled() ? [] : machines.map((machine) => ({
        machine,
        availability: engine.getAgentAvailability(machine.id).catch(() => null)
    }))
    for (const probe of probes) {
        const { machine } = probe
        const availability = await probe.availability
        if (!availability) continue
        const rankers = AI_SEARCH_CLI_AGENTS.filter((agent) =>
            availability.agents.some((item) => item.agent === agent && item.available)
        )
        if (rankers.length > 0) machineRankers.push({ machineId: machine.id, agents: rankers })
        if (!mayRank(machine)) continue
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
        if (isSettled()) break
    }

    const agents = AI_SEARCH_AGENTS.map((agent) => statusByAgent.get(agent)!)
    const firstAvailable = agents.find((entry) => entry.available)?.agent ?? null
    const resolvedAgent = configuredAgent === 'auto'
        ? (providerSetting === 'invalid' ? null : firstAvailable)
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
        // Agents left unprobed have no known status to report.
        agents: isSettled()
            ? agents.filter((entry) => entry.agent === (resolvedAgent ?? preferredAgent))
            : agents,
        configuredMachineId: configuredMachineId ?? null,
        ...(options.rankerOnly ? {} : { machines: machineRankers })
    }
}

/** Split a scope to the size one content-index query accepts. */
function chunkSessionScope(sessionIds: readonly string[]): string[][] {
    const encoder = new TextEncoder()
    const chunks: string[][] = []
    let current: string[] = []
    let bytes = 2
    for (const id of sessionIds) {
        const size = encoder.encode(JSON.stringify(id)).byteLength + 1
        if (current.length > 0 && bytes + size > MAX_CONTENT_SEARCH_SESSION_SCOPE_BYTES) {
            chunks.push(current)
            current = []
            bytes = 2
        }
        current.push(id)
        bytes += size
    }
    if (current.length > 0) chunks.push(current)
    return chunks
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
} {
    const scopeSet = scopedSessionIds ? new Set(scopedSessionIds) : null
    const scopedSessions = scopeSet
        ? sessions.filter((session) => scopeSet.has(session.id))
        : sessions

    const keywords = extractAiSearchKeywords(query)
    const normalizedTerms = keywords
        .map((term) => normalizeSessionSearchQuery(term))
        .filter(Boolean)

    // 1. Gather FTS5 message-content matches for every extracted keyword. A
    //    scope covering all sessions needs no filter; a large one is split.
    const scopedById = new Map(scopedSessions.map((session) => [session.id, session]))
    const scopeChunks: Array<readonly string[] | undefined> = scopedSessions.length === sessions.length
        ? [undefined]
        : chunkSessionScope([...scopedById.keys()])
    const contentTermsBySessionId = new Map<string, number>()
    const hitsByTerm: MessageContentSearchMatch[][] = []
    for (const term of keywords) {
        if (Array.from(term).length < 2) continue
        const hits = scopeChunks
            .flatMap((chunk) => engine.searchSessionContent(term, namespace, PER_KEYWORD_CONTENT_LIMIT, chunk))
            .filter((hit) => scopedById.has(hit.sessionId))
        if (scopeChunks.length > 1) {
            // Restore the index's own order (most recently updated first).
            hits.sort((a, b) =>
                (scopedById.get(b.sessionId)?.updatedAt ?? 0) - (scopedById.get(a.sessionId)?.updatedAt ?? 0)
            )
        }
        const kept = hits.slice(0, PER_KEYWORD_CONTENT_LIMIT)
        if (kept.length > 0) hitsByTerm.push(kept)
        for (const sessionId of new Set(kept.map((hit) => hit.sessionId))) {
            contentTermsBySessionId.set(sessionId, (contentTermsBySessionId.get(sessionId) ?? 0) + 1)
        }
    }

    //    Take snippets from each term in turn, most selective first, so common
    //    terms cannot crowd out a rare identifier.
    hitsByTerm.sort((a, b) => a.length - b.length)
    const matchesByKey = new Map<string, MessageContentSearchMatch>()
    for (let rank = 0; rank < PER_KEYWORD_CONTENT_LIMIT; rank += 1) {
        for (const hits of hitsByTerm) {
            const hit = hits[rank]
            if (!hit) continue
            const key = `${hit.sessionId}:${hit.messageId}`
            if (!matchesByKey.has(key) && matchesByKey.size < MAX_CONTENT_MATCHES) {
                matchesByKey.set(key, hit)
            }
        }
    }

    // 2. Score metadata relevance across all scoped sessions so quiet/aged sessions
    //    matching any keyword are included ahead of unrelated recent sessions.
    const rankedSessions = [...scopedSessions].map((session) => {
        let metaScore = 0
        for (const term of normalizedTerms) {
            metaScore += scoreSessionSearchMatch(session, term)
        }
        const contentTerms = contentTermsBySessionId.get(session.id) ?? 0
        return { session, metaScore, contentTerms }
    })

    rankedSessions.sort((a, b) => {
        const aRelevant = (a.metaScore > 0 ? 2 : 0) + (a.contentTerms > 0 ? 1 : 0)
        const bRelevant = (b.metaScore > 0 ? 2 : 0) + (b.contentTerms > 0 ? 1 : 0)
        if (bRelevant !== aRelevant) return bRelevant - aRelevant
        if (b.metaScore !== a.metaScore) return b.metaScore - a.metaScore
        if (b.contentTerms !== a.contentTerms) return b.contentTerms - a.contentTerms
        return (b.session.updatedAt ?? 0) - (a.session.updatedAt ?? 0)
    })

    const selectedSessions = rankedSessions.slice(0, MAX_CANDIDATE_SESSIONS).map((row) => row.session)
    const contentMatches: AiSessionSearchCandidateMatch[] = [...matchesByKey.values()].map((hit) => ({
        sessionId: hit.sessionId,
        messageId: hit.messageId,
        role: hit.role,
        snippet: hit.snippet
    }))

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
        matchesByKey
    }
}

function rankerChangedError(): AiSessionSearchError {
    return new AiSessionSearchError(
        'ranker_changed',
        'The AI search ranker changed since it was shown. Review the new recipient and search again.',
        409
    )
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
        configuredMachineId?: string
        expectedRanker?: AiSearchExpectedRanker
        /** Asked right before sending: are the settings passed here still the saved ones? */
        settingsUnchanged?: () => Promise<boolean>
        timeoutMs?: number
        signal?: AbortSignal
        env?: TitleProviderEnvironment
        providerConfig?: AiSearchProviderConfig | 'invalid' | null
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
    const providerSetting = options.providerConfig === undefined
        ? readAiSearchProviderConfig(options.env)
        : options.providerConfig
    const providerConfig = providerSetting === 'invalid' ? null : providerSetting
    const availability = await resolveAiSearchAgents(
        engine,
        options.namespace,
        configuredAgent,
        configuredModels,
        {
            env: options.env,
            providerConfig: providerSetting,
            configuredMachineId: options.configuredMachineId,
            preferredMachineId: options.expectedRanker?.machineId,
            rankerOnly: true
        }
    )
    const targetAgent = availability.resolvedAgent
    const targetEntry = targetAgent
        ? availability.agents.find((entry) => entry.agent === targetAgent)
        : undefined
    const targetModel = targetAgent
        ? (configuredModels[targetAgent]
            ?? (targetAgent === AI_SEARCH_PROVIDER_AGENT ? providerConfig?.model : undefined))
        : undefined
    const targetMachineId = targetAgent === AI_SEARCH_PROVIDER_AGENT
        ? 'hub'
        : targetEntry?.machineId

    if (!targetAgent || !targetMachineId || (targetAgent === AI_SEARCH_PROVIDER_AGENT && !providerConfig)) {
        const detail = providerSetting === 'invalid' && (configuredAgent === 'auto' || configuredAgent === AI_SEARCH_PROVIDER_AGENT)
            ? 'The AI search provider is misconfigured. Set HAPI_AI_SEARCH_PROVIDER_BASE_URL, _API_KEY, and _MODEL together on the hub, or unset all three.'
            : configuredAgent !== AI_SEARCH_PROVIDER_AGENT
                && availability.agents.some((entry) => entry.reason === AI_SEARCH_MACHINE_UNAVAILABLE)
            ? 'The machine chosen for AI search is offline or cannot rank searches. Bring it back online or choose another in Settings.'
            : configuredAgent === 'auto'
            ? `No hub provider or supported CLI agent (${AI_SEARCH_CLI_AGENTS.join(', ')}) is available for AI search`
            : `Configured AI search ranker "${configuredAgent}" is not available`
        throw new AiSessionSearchError('unavailable', detail, 503)
    }

    // Discovery can take a while; the search may have been canceled meanwhile.
    if (options.signal?.aborted) {
        throw new AiSessionSearchError('failed', 'AI search was canceled', 502)
    }

    const expected = options.expectedRanker
    if (expected && (
        expected.agent !== targetAgent
        || expected.model !== (targetModel ?? null)
        || expected.machineId !== targetEntry?.machineId
        || expected.endpointId !== targetEntry?.endpointId
        || Boolean(expected.usesTitleProvider) !== Boolean(targetEntry?.usesTitleProvider)
    )) {
        throw rankerChangedError()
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

    // Only rows that fit the runner's prompt limit are sent, so only their IDs
    // are accepted back.
    const packed = packAiSearchPrompt({
        query,
        limit,
        sessions: candidates.candidateSessions,
        contentMatches: candidates.contentMatches
    })
    const prompt = packed.prompt
    const allowedSessionIds = new Set(packed.sessions.map((session) => session.id))
    const allowedMessageIdsBySession = new Map<string, Set<string>>()
    for (const match of packed.contentMatches) {
        allowedSessionIds.add(match.sessionId)
        const messageIds = allowedMessageIdsBySession.get(match.sessionId) ?? new Set<string>()
        messageIds.add(match.messageId)
        allowedMessageIdsBySession.set(match.sessionId, messageIds)
    }
    const timeoutMs = options.timeoutMs ?? AI_SEARCH_DEFAULT_TIMEOUT_MS
    // Runner discovery can take a while, and the owner may have saved another
    // ranker or machine meanwhile.
    if (options.settingsUnchanged && !await options.settingsUnchanged()) {
        throw rankerChangedError()
    }
    if (options.signal?.aborted) {
        throw new AiSessionSearchError('failed', 'AI search was canceled', 502)
    }
    const rpcResult = targetAgent === AI_SEARCH_PROVIDER_AGENT
        ? await runAiSearchViaProvider(providerConfig!, prompt, {
            model: targetModel,
            // Unset lets HAPI_AI_SEARCH_PROVIDER_TIMEOUT_MS take effect.
            timeoutMs: options.timeoutMs,
            signal: options.signal,
            fetchImpl: options.providerFetch
        })
        : await engine.runAiSearchPrompt(
            options.namespace,
            targetMachineId,
            {
                agent: targetAgent,
                ...(targetModel ? { model: targetModel } : {}),
                prompt,
                timeoutMs
            },
            timeoutMs + AI_SEARCH_RUNNER_GRACE_MS,
            options.signal
        ).catch((error: unknown) => {
            // The runner left between discovery and dispatch; nothing was sent.
            if (!(error instanceof RpcTargetMissingError)) throw error
            throw new AiSessionSearchError(
                'unavailable',
                `The runner for AI search agent "${targetAgent}" disconnected before the search was sent`,
                503
            )
        })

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
        allowedSessionIds,
        allowedMessageIdsBySession,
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

    // Ranking can take a while, so a session may have been deleted or changed since.
    const currentSessionsById = new Map(
        engine.getSessionsByNamespace(options.namespace).map((session) => [session.id, session])
    )
    const results = parsed.flatMap((entry) => {
        const session = currentSessionsById.get(entry.sessionId)
        if (!session) return []
        return [{
            session,
            score: entry.score,
            reason: entry.reason,
            // Only a message the ranker cited; a keyword hit is not its evidence.
            // A rewind may have deleted it while the ranker was running.
            match: entry.messageId && engine.hasSessionMessage(entry.sessionId, entry.messageId)
                ? candidates.matchesByKey.get(`${entry.sessionId}:${entry.messageId}`) ?? null
                : null
        }]
    })

    return {
        query,
        agent: targetAgent,
        model: targetModel ?? null,
        machineId: targetMachineId,
        keywords: candidates.keywords,
        candidateCount: packed.sessions.length,
        contentMatchCount: packed.contentMatches.length,
        results
    }
}
