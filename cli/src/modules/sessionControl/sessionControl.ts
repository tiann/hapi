/** The actions of the web session menu for the CLI and MCP tools. The hub decides whether each one is allowed. */

import axios, { type AxiosInstance } from 'axios'
import { classifyKind, isObject, usesModelReasoningEffort } from '@hapi/protocol'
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

// Archive waits for the agent process to stop.
const REQUEST_TIMEOUT_MS = 90_000

export type SessionAction =
    | { type: 'archive' }
    | { type: 'delete' }
    | { type: 'rename'; name: string }
    /** `default` goes back to the agent's own model or effort. */
    | { type: 'set-model'; model: string; effort?: string }
    | { type: 'set-effort'; effort: string }
    | { type: 'approve' | 'deny'; requestId: string }

export type SessionControlOptions = {
    apiUrl?: string
    accessToken?: string
    http?: AxiosInstance
}

type HubRequest = { method: 'post' | 'patch' | 'delete'; path: string; data?: unknown }

const orDefault = (value: string): string | null => value === 'default' ? null : value

function modelValue(flavor: string, model: string): string | { provider: string; modelId: string } | null {
    if (model === 'default' && (flavor === 'pi' || flavor === 'codex')) {
        throw new PingPeerError('bad_args', `a running ${flavor} session cannot go back to a default model; name one`)
    }
    const slash = model.indexOf('/')
    return flavor === 'pi' && slash > 0
        ? { provider: model.slice(0, slash), modelId: model.slice(slash + 1) }
        : orDefault(model)
}

function hubRequest(action: SessionAction, flavor: string): HubRequest {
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
                data: {
                    model: modelValue(flavor, action.model),
                    ...(action.effort === undefined ? {} : { effort: orDefault(action.effort) })
                }
            }
        case 'set-effort':
            return usesModelReasoningEffort(flavor)
                ? { method: 'post', path: '/model-reasoning-effort', data: { modelReasoningEffort: orDefault(action.effort) } }
                : { method: 'post', path: '/effort', data: { effort: orDefault(action.effort) } }
        case 'approve':
        case 'deny':
            return { method: 'post', path: `/permissions/${encodeURIComponent(action.requestId)}/${action.type}`, data: {} }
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

    if (action.type === 'approve') {
        // An approval without answers dismisses the question instead of answering it.
        const request = (await getSession(apiUrl, jwt, session.id, http)).agentState?.requests?.[action.requestId]
        if (request && classifyKind(request.tool) === 'input' && isObject(request.arguments) && Array.isArray(request.arguments.questions)) {
            throw new PingPeerError('bad_args', `request ${action.requestId} is a question; answer it in the web app`)
        }
    }

    // The hub treats a missing flavor as claude.
    const { method, path, data } = hubRequest(action, session.metadata?.flavor ?? 'claude')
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
