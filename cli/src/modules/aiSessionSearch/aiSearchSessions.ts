import axios, { type AxiosInstance } from 'axios'
import { AI_SEARCH_CLIENT_TIMEOUT_MS, type AiSearchAgentSetting } from '@hapi/protocol'
import { isPeerToolsDisabled } from '@/modules/common/peerTools'
import {
    authHeaders,
    exchangeJwt,
    PingPeerError,
    resolveAccessToken,
    resolveApiUrl
} from '@/modules/pingPeer/pingPeer'
import { stripTerminalControls } from '@hapi/protocol/peerDisplayTitle'

export type AiSearchSessionResultRow = {
    session: {
        id: string
        active?: boolean
        metadata?: {
            name?: string | null
            flavor?: string | null
            summary?: { text?: string | null } | null
            promptTitle?: string | null
            path?: string | null
        } | null
    }
    score: number
    reason: string
    match?: {
        messageId: string
        role: 'user' | 'assistant'
        seq: number
        createdAt: number
        snippet: string
        truncated: boolean
    } | null
}

export type AiSearchSessionsResponse = {
    query: string
    agent: string
    machineId: string
    results: AiSearchSessionResultRow[]
}

export type AiSearchSessionsOptions = {
    query: string
    limit?: number
    agent?: AiSearchAgentSetting
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
    /** Cancels the search, including the model call it started on the hub. */
    signal?: AbortSignal
}

export async function aiSearchSessions(
    options: AiSearchSessionsOptions
): Promise<AiSearchSessionsResponse> {
    if (isPeerToolsDisabled()) {
        throw new PingPeerError(
            'disabled',
            'peer session tools are disabled on this machine (HAPI_DISABLE_PEER_TOOLS is set)'
        )
    }

    const query = options.query.trim()
    if (!query) {
        throw new PingPeerError('bad_args', 'query is required')
    }

    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    const jwt = await exchangeJwt(apiUrl, accessToken, http, options.signal)

    const response = await http.post(
        `${apiUrl}/api/sessions/ai-search`,
        {
            query,
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
            ...(options.agent !== undefined ? { agent: options.agent } : {})
        },
        {
            headers: {
                ...authHeaders(jwt),
                'Content-Type': 'application/json'
            },
            timeout: AI_SEARCH_CLIENT_TIMEOUT_MS,
            signal: options.signal,
            validateStatus: () => true
        }
    )

    if (response.status < 200 || response.status >= 300) {
        const detail = typeof response.data?.error === 'string'
            ? response.data.error
            : `HTTP ${response.status}`
        if (response.status === 401 || response.status === 403) {
            throw new PingPeerError('auth_failed', `AI session search unauthorized: ${detail}`)
        }
        if (response.status === 504) {
            throw new PingPeerError('timeout', `AI session search timed out: ${detail}`)
        }
        throw new PingPeerError('send_failed', `AI session search failed: ${detail}`)
    }

    return response.data as AiSearchSessionsResponse
}

function cleanLine(value: string, maxChars: number): string {
    return stripTerminalControls(value).replace(/\s+/g, ' ').trim().slice(0, maxChars)
}

export function formatAiSearchSessionsResult(
    response: AiSearchSessionsResponse,
    options: { excludeSessionId?: string; maxRows?: number } = {}
): string {
    const filtered = response.results
        .filter((row) => !options.excludeSessionId || row.session.id !== options.excludeSessionId)
        .slice(0, options.maxRows ?? 15)

    if (filtered.length === 0) {
        return `No historical sessions matched "${cleanLine(response.query, 80)}" (via ${response.agent}).`
    }

    const lines = [
        `# AI session search via ${response.agent} (${filtered.length} match${filtered.length === 1 ? '' : 'es'})`
    ]
    for (const row of filtered) {
        const s = row.session
        const title = cleanLine(
            s.metadata?.name || s.metadata?.summary?.text || s.metadata?.promptTitle || s.id,
            80
        )
        const state = s.active ? 'a' : 'i'
        const flavor = s.metadata?.flavor || 'unknown'
        const reason = row.reason ? ` — ${cleanLine(row.reason, 160)}` : ''
        const snippet = row.match?.snippet
            ? `\n  [${row.match.role} msg=${row.match.messageId}] ${cleanLine(row.match.snippet, 160)}`
            : ''
        lines.push(`${s.id} ${state} ${flavor} ${title}${reason}${snippet}`)
    }
    return lines.join('\n')
}
