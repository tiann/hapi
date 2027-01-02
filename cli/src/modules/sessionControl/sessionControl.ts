/** The actions of the web session menu for the CLI and MCP tools. The hub decides whether each one is allowed. */

import axios, { type AxiosInstance } from 'axios'
import { CLAUDE_EFFORT_LEVELS, classifyKind, isObject, usesModelReasoningEffort } from '@hapi/protocol'
import { normalizeSessionIdPrefix } from '@hapi/protocol/sessionCitation'
import {
    PingPeerError,
    assertPeerToolsEnabled,
    authHeaders,
    exchangeJwt,
    getSession,
    listSessions,
    resolveAccessToken,
    resolveApiUrl,
    resolvePeerSessionLabel,
    resolveSessionByPrefix
} from '@/modules/pingPeer/pingPeer'

// The hub gives an archive up to 90 s to stop the agent process.
const REQUEST_TIMEOUT_MS = 120_000

export type SessionAction =
    | { type: 'archive' }
    | { type: 'delete' }
    | { type: 'rename'; name: string }
    | { type: 'set-model'; model: string; effort?: string }
    | { type: 'set-effort'; effort: string }
    | { type: 'approve' | 'deny'; requestId: string }

export type SessionControlOptions = {
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
}

type HubRequest = { method: 'post' | 'patch' | 'delete'; path: string; data?: unknown }

function modelValue(flavor: string, model: string): string | { provider: string; modelId: string } {
    const slash = model.indexOf('/')
    return flavor === 'pi' && slash > 0
        ? { provider: model.slice(0, slash), modelId: model.slice(slash + 1) }
        : model
}

function hubRequest(action: SessionAction, flavor: string): HubRequest {
    // Claude ignores an unknown effort, so a typo would look like a success.
    if ('effort' in action && action.effort !== undefined && flavor === 'claude'
        && !(CLAUDE_EFFORT_LEVELS as string[]).includes(action.effort)) {
        throw new PingPeerError('bad_args', `unknown effort '${action.effort}'; use ${CLAUDE_EFFORT_LEVELS.join(', ')}`)
    }
    switch (action.type) {
        case 'archive':
            return { method: 'post', path: '/archive' }
        case 'delete':
            return { method: 'delete', path: '' }
        case 'rename':
            return { method: 'patch', path: '', data: { name: action.name } }
        case 'set-model':
            return {
                method: 'post',
                path: '/model',
                data: { model: modelValue(flavor, action.model), effort: action.effort }
            }
        case 'set-effort':
            return usesModelReasoningEffort(flavor)
                ? { method: 'post', path: '/model-reasoning-effort', data: { modelReasoningEffort: action.effort } }
                : { method: 'post', path: '/effort', data: { effort: action.effort } }
        case 'approve':
            return { method: 'post', path: `/permissions/${encodeURIComponent(action.requestId)}/approve`, data: {} }
        case 'deny':
            // Without a decision Codex stops the whole turn.
            return { method: 'post', path: `/permissions/${encodeURIComponent(action.requestId)}/deny`, data: { decision: 'denied' } }
    }
}

export async function controlSession(
    sessionIdPrefix: string,
    action: SessionAction,
    options: SessionControlOptions = {}
): Promise<{ sessionId: string; name: string }> {
    assertPeerToolsEnabled()
    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    const jwt = await exchangeJwt(apiUrl, accessToken, http)
    const session = resolveSessionByPrefix(await listSessions(apiUrl, jwt, http), normalizeSessionIdPrefix(sessionIdPrefix))

    // The hub treats a missing flavor as claude.
    const flavor = session.metadata?.flavor ?? 'claude'
    if (action.type === 'approve' || (action.type === 'deny' && flavor === 'codex')) {
        // An approval without answers dismisses the question instead of answering
        // it, and denying a Codex question stops the whole turn.
        const request = (await getSession(apiUrl, jwt, session.id, http)).agentState?.requests?.[action.requestId]
        if (request && classifyKind(request.tool) === 'input' && isObject(request.arguments) && Array.isArray(request.arguments.questions)) {
            throw new PingPeerError('bad_args', `request ${action.requestId} is a question; answer it in the web app`)
        }
    }

    const { method, path, data } = hubRequest(action, flavor)
    const response = await http.request({
        method,
        url: `${apiUrl}/api/sessions/${encodeURIComponent(session.id)}${path}`,
        data,
        headers: authHeaders(jwt),
        timeout: REQUEST_TIMEOUT_MS,
        validateStatus: () => true
    })
    if (response.status < 200 || response.status >= 300 || response.data?.ok !== true) {
        const detail = typeof response.data?.error === 'string' ? response.data.error : `HTTP ${response.status}`
        throw new PingPeerError('apply_failed', `${action.type} failed for ${session.id}: ${detail}`)
    }
    return { sessionId: session.id, name: action.type === 'rename' ? action.name : resolvePeerSessionLabel(session) }
}
