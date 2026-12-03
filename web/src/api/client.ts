import { HubClock } from '@/lib/hubClock'
import type { AttachedJob } from '@hapi/protocol'
import type { BranchConversationRequest, BranchConversationResponse } from '@hapi/protocol/apiTypes'
import { isAuthRejectionStatus } from '@/lib/authConnection'
import type {
    AttachmentMetadata,
    AbortChunkedUploadResponse,
    AuthResponse,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    UploadChunkResponse,
    CodexLocalSessionsResponse,
    CodexDuplicateSessionsResponse,
    CodexMergeDuplicateSessionsResponse,
    CodexDesktopScriptResponse,
    CodexDesktopSyncRequest,
    CodexDesktopStatusResponse,
    CodexArchiveSessionResponse,
    DecryptedMessage,
    ForkBoundary,
    ForkPreviewResponse,
    CodexCollaborationMode,
    CopilotAgentMode,
    FileSearchResponse,
    MachinesResponse,
    MessageContextResponse,
    MessagesResponse,
    ClaudeImportSessionsResponse,
    ClaudeLocalSessionsResponse,
    CursorImportSessionsResponse,
    CursorLocalSessionsResponse,
    OpencodeImportSessionsResponse,
    OpencodeLocalSessionsResponse,
    PermissionMode,
    PiImportSessionsResponse,
    PiLocalSessionsResponse,
    PushSubscriptionPayload,
    PushUnsubscribePayload,
    PushVapidPublicKeyResponse,
    SlashCommandsResponse,
    SkillsResponse,
    SpawnResponse,
    VisibilityPayload,
    HapiSessionExportResponse,
    HubHealthResponse,
    SessionResponse,
    SessionContentMatchesResponse,
    SessionTitleSuggestionResponse,
    ScratchlistSessionIdsResponse,
    SessionsResponse,
    SessionContentSearchResponse
} from '@/types/api'
import type {
    AgyModelsResponse,
    AgentAvailabilityResponse,
    AgentQuotasResponse,
    CodexModelsResponse,
    CursorMigrateOutcome,
    CursorMigrateToAcpRequest,
    CursorChatStoreStatus,
    CursorModelsResponse,
    DeleteUploadResponse,
    DshModelsResponse,
    FileReadResponse,
    GitCommandResponse,
    GrokModelsResponse,
    KimiModelsResponse,
    CopilotModelsResponse,
    GrokReasoningEffortResponse,
    CopilotReasoningEffortResponse,
    KimiReasoningEffortResponse,
    ListDirectoryResponse,
    MachineListDirectoryResponse,
    MachinePathsExistsResponse,
    OpencodeModelsResponse,
    OpencodeModelVariantsResponse,
    OpencodeReasoningEffortResponse,
    PiModelsResponse,
    ClaudeModelsResponse,
    QueuedStateResponse,
    ReopenSessionResponse,
    SqliteStorageUsageResponse,
    HubSettingsResponse,
    UpdateHubSettingsRequest,
    UsageQuotasResponse,
    UsageSummaryResponse,
    UploadFileResponse
} from '@hapi/protocol/apiTypes'
import { fetchThroughAuthProxy } from '@/api/authProxy'
import { FOLLOW_SESSION_REDIRECTS_HEADER } from '@hapi/protocol'
import type { SessionReadState, SessionReadStateRequest, AgentFlavor, MessageDeliveryMode } from '@hapi/protocol'
import type { PasskeyListResponse, PasskeyBrowserStartRequest, PasskeyBrowserStartResponse, PasskeyBrowserExchangeResponse } from '@hapi/protocol'

import type { CancelMessageResponse, SteerQueuedMessageResponse } from '@hapi/protocol/schemas'
import type { TranscriptionMode, TranscriptionProvider, TranscriptionProviderInfo } from '@hapi/protocol/voice'

export type RetryIndeterminateMessageResponse =
    | { status: 'retried' | 'already-queued' | 'retry-unavailable'; localId: string | null }
    | { status: 'invoked'; message: DecryptedMessage }
    | { status: 'not-found' }

export type ProviderCredentialSource = 'env' | 'settings' | 'none'

export interface MaskedCredentialStatus {
    configured: boolean
    source: ProviderCredentialSource
    hint: string | null
    editable: boolean
}

export interface TranscriptionCredentialStatus {
    openai: MaskedCredentialStatus
    elevenlabs: MaskedCredentialStatus
    deepgram: MaskedCredentialStatus
    groq: MaskedCredentialStatus
    openaiCompatible: {
        configured: boolean
        source: ProviderCredentialSource
        baseUrl: string | null
        model: string | null
        baseUrlEditable: boolean
        modelEditable: boolean
        apiKey: MaskedCredentialStatus
    }
    voiceBackends: {
        elevenlabs: MaskedCredentialStatus
        geminiLive: MaskedCredentialStatus
        qwenRealtime: MaskedCredentialStatus
    }
    /** Optional: older hub versions won't send this. */
    elevenLabsMaxDurationSeconds?: {
        value: number
        source: ProviderCredentialSource
        editable: boolean
    }
}

export interface TranscriptionCredentialsUpdate {
    openai?: string | null
    elevenlabs?: string | null
    deepgram?: string | null
    groq?: string | null
    openaiCompatible?: {
        baseUrl?: string | null
        model?: string | null
        apiKey?: string | null
    }
    geminiLive?: string | null
    qwenRealtime?: string | null
    /** null resets to the hub default (1800s) */
    elevenLabsMaxDurationSeconds?: number | null
}

// Keep scoped content-search bodies comfortably below the Hub's 256 KiB
// request limit. The remaining space covers the query, limit, and JSON body
// framing; callers still get one merged result set for large visible scopes.
const CONTENT_SEARCH_SCOPE_CHUNK_BYTES = 192 * 1024

function chunkContentSearchSessionIds(sessionIds: readonly string[]): string[][] {
    if (sessionIds.length === 0) return []

    const encoder = new TextEncoder()
    const chunks: string[][] = []
    let current: string[] = []
    let currentBytes = 2 // []

    for (const sessionId of sessionIds) {
        const itemBytes = encoder.encode(JSON.stringify(sessionId)).byteLength
        const separatorBytes = current.length > 0 ? 1 : 0
        if (
            current.length > 0
            && currentBytes + separatorBytes + itemBytes > CONTENT_SEARCH_SCOPE_CHUNK_BYTES
        ) {
            chunks.push(current)
            current = []
            currentBytes = 2
        }

        current.push(sessionId)
        currentBytes += (current.length > 1 ? 1 : 0) + itemBytes
    }

    if (current.length > 0) chunks.push(current)
    return chunks
}

function mergeContentSearchResponses(
    responses: SessionContentSearchResponse[],
    limit: number
): SessionContentSearchResponse {
    const results = responses
        .flatMap(response => response.results)
        .sort((a, b) => (
            b.session.updatedAt - a.session.updatedAt
            || b.match.seq - a.match.seq
            || b.match.createdAt - a.match.createdAt
            || a.session.id.localeCompare(b.session.id)
        ))

    return {
        results: results.slice(0, limit),
        hasPotentiallyIncompleteResults: responses.some(response => response.hasPotentiallyIncompleteResults)
    }
}

type ApiClientOptions = {
    baseUrl?: string
    getToken?: () => string | null
    onUnauthorized?: () => Promise<string | null>
}

type ErrorPayload = {
    error?: unknown
    code?: unknown
}

function parseErrorCode(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.code === 'string') return parsed.code
        if (typeof parsed.error === 'string') return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

function parseErrorDisplay(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as ErrorPayload
        if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) return parsed.error
        return undefined
    } catch {
        return undefined
    }
}

/**
 * User-facing message for a failed API call: unwrap the hub's human error
 * string instead of leaking the raw `HTTP <status>: <body>` envelope.
 */
export function apiErrorMessage(error: unknown, fallback: string): string {
    if (!(error instanceof ApiError)) {
        return error instanceof Error && error.message.trim().length > 0 ? error.message : fallback
    }
    return parseErrorDisplay(error.body ?? '') ?? error.code?.trim() ?? fallback
}

export class ApiError extends Error {
    status: number
    code?: string
    body?: string

    constructor(message: string, status: number, code?: string, body?: string) {
        super(message)
        this.name = 'ApiError'
        this.status = status
        this.code = code
        this.body = body
    }
}

/**
 * The page stopped waiting for the hub's answer to a request that changes something. Whether the hub
 * had done the thing by then is not known: it may have, and what it says of it still arrives.
 */
export class ApiTimeoutError extends Error {
    readonly timedOut = true

    constructor(readonly method: string, readonly timeoutMs: number) {
        super(`No answer from the hub within ${Math.round(timeoutMs / 1000)}s: ${method}`)
        this.name = 'ApiTimeoutError'
    }
}

/**
 * How long the page waits for the hub's answer to a request that changes something. An answer lost
 * on the way would otherwise leave the request hanging until the browser gave up on the connection,
 * with the row it took away gone and nothing said. Most of what the hub asks of a CLI it waits 30s
 * for itself, and answers with a reason when that runs out.
 */
export const WRITE_REQUEST_TIMEOUT_MS = 30_000

/**
 * What a request is sent with: what fetch takes, and `timeoutMs`, how long to wait for the answer of
 * one that changes something in place of `WRITE_REQUEST_TIMEOUT_MS` — `null` to wait for as long as
 * it takes, for what may legitimately take longer: a body still on its way up, or a process to start.
 */
export type ApiRequestInit = RequestInit & { timeoutMs?: number | null }

type Wait = {
    /** The signal the request goes out with; none when there is nothing to abort it for. */
    signal?: AbortSignal
    /** Whether the wait ran out: the request is over for this page, whatever the hub goes on to do. */
    gaveUp: () => boolean
    /** Ends the watch: the answer came, or the caller took the request back. */
    stopWaiting: () => void
}

const NOTHING_TO_STOP: Wait = { gaveUp: () => false, stopWaiting: () => {} }

/**
 * Watches one request's wait for its answer. With no wait and no signal of the caller's the request
 * goes out as it is; with both, it goes out with a signal that aborts when either does, with the
 * reason of the one that did — the caller's cancel stays a cancel, and the wait running out is known
 * here as that. (`AbortSignal.any` is not in every browser the page runs in.)
 */
function beginWait(callerSignal: AbortSignal | null | undefined, waitMs: number | null): Wait {
    if (waitMs === null) return callerSignal ? { ...NOTHING_TO_STOP, signal: callerSignal } : NOTHING_TO_STOP
    const own = new AbortController()
    let gaveUp = false
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        timer = undefined
        gaveUp = true
        // What `AbortSignal.timeout()` rejects with too: a request the page gave up on tells apart from one it cancelled.
        own.abort(new DOMException('No answer in time', 'TimeoutError'))
    }, waitMs)
    const stopWaiting = () => {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
    }
    if (!callerSignal) return { signal: own.signal, gaveUp: () => gaveUp, stopWaiting }
    const either = new AbortController()
    const onCallerAbort = () => either.abort(callerSignal.reason)
    const onOwnAbort = () => either.abort(own.signal.reason)
    // A signal aborted already does not say so again: the request is not to go out at all.
    if (callerSignal.aborted) onCallerAbort()
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true })
    own.signal.addEventListener('abort', onOwnAbort, { once: true })
    return {
        signal: either.signal,
        gaveUp: () => gaveUp,
        stopWaiting: () => {
            stopWaiting()
            callerSignal.removeEventListener('abort', onCallerAbort)
            own.signal.removeEventListener('abort', onOwnAbort)
        },
    }
}

export class ApiClient {
    readonly hubClock = new HubClock()
    private token: string
    private readonly baseUrl: string | null
    private readonly getToken: (() => string | null) | null
    private readonly onUnauthorized: (() => Promise<string | null>) | null
    private followUpDefaultSupport: Promise<boolean> | null = null

    constructor(token: string, options?: ApiClientOptions) {
        this.token = token
        this.baseUrl = options?.baseUrl ?? null
        this.getToken = options?.getToken ?? null
        this.onUnauthorized = options?.onUnauthorized ?? null
    }

    private buildUrl(path: string): string {
        if (!this.baseUrl) {
            return path
        }
        try {
            return new URL(path, this.baseUrl).toString()
        } catch {
            return path
        }
    }

    private async request<T>(
        path: string,
        init?: ApiRequestInit,
        attempt: number = 0,
        overrideToken?: string | null
    ): Promise<T> {
        // `timeoutMs` is for this method and not for fetch.
        const { timeoutMs, signal, ...rest } = init ?? {}
        const method = (rest.method ?? 'GET').toUpperCase()
        const changesSomething = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE'
        const waitMs = timeoutMs !== undefined ? timeoutMs : changesSomething ? WRITE_REQUEST_TIMEOUT_MS : null
        const headers = new Headers(rest.headers)
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        // The session route rebinds to a survivor's id (getMergedSessionRedirectId).
        headers.set(FOLLOW_SESSION_REDIRECTS_HEADER, '1')
        if (rest.body !== undefined && !(rest.body instanceof FormData) && !headers.has('content-type')) {
            headers.set('content-type', 'application/json')
        }

        // The wait covers the answer's body too: headers that arrive and a body that does not is no answer.
        const wait = beginWait(signal, waitMs)
        try {
            const res = await fetchThroughAuthProxy(this.buildUrl(path), {
                ...rest,
                headers,
                ...(wait.signal ? { signal: wait.signal } : {})
            })

            if (res.status === 401) {
                wait.stopWaiting()
                if (attempt === 0 && this.onUnauthorized) {
                    const refreshed = await this.onUnauthorized()
                    if (refreshed) {
                        this.token = refreshed
                        return await this.request<T>(path, init, attempt + 1, refreshed)
                    }
                }
                throw new Error('Session expired. Please sign in again.')
            }

            if (!res.ok) {
                const body = await res.text().catch(() => '')
                const code = parseErrorCode(body)
                throw new ApiError(
                    `HTTP ${res.status} ${res.statusText}: ${body}`,
                    res.status,
                    code,
                    body || undefined
                )
            }

            return await res.json() as T
        } catch (error) {
            // A browser rejects an aborted fetch with its own AbortError; the wait running out is told apart here.
            if (wait.gaveUp()) throw new ApiTimeoutError(method, waitMs as number)
            throw error
        } finally {
            wait.stopWaiting()
        }
    }

    async authenticate(
        auth: { initData: string } | { accessToken: string } | { passkeySession: string },
        options?: { signal?: AbortSignal }
    ): Promise<AuthResponse> {
        const res = await fetchThroughAuthProxy(this.buildUrl('/api/auth'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(auth),
            ...(options?.signal ? { signal: options.signal } : {})
        })

        if (!res.ok) {
            let body: string
            try { body = await res.text() }
            catch (error) {
                // Headers already establish a transient server failure. A partial
                // credential rejection must still remain retryable.
                if (!isAuthRejectionStatus(res.status)) {
                    throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}`, res.status)
                }
                throw error
            }
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Auth failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    /** Unauthenticated JSON POST used by the passkey login ceremony. */
    private async postPublic<T>(path: string, body: unknown, label: string): Promise<T> {
        const res = await fetchThroughAuthProxy(this.buildUrl(path), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        })
        if (!res.ok) {
            const text = await res.text().catch(() => '')
            const code = parseErrorCode(text)
            const detail = text ? `: ${text}` : ''
            throw new ApiError(`${label}: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, text || undefined)
        }
        return await res.json() as T
    }

    async startPasskeyBrowser(operation: 'login' | 'register', body: PasskeyBrowserStartRequest): Promise<PasskeyBrowserStartResponse> {
        const path = `/api/passkey/browser/${operation}/start`
        return operation === 'register'
            ? await this.request(path, { method: 'POST', body: JSON.stringify(body) })
            : await this.postPublic(path, body, 'Passkey sign-in failed')
    }

    async exchangePasskeyCode(code: string, verifier: string): Promise<PasskeyBrowserExchangeResponse> {
        return await this.postPublic('/api/passkey/browser/exchange', { code, verifier }, 'Passkey sign-in failed')
    }

    async listPasskeys(): Promise<PasskeyListResponse> {
        return await this.request<PasskeyListResponse>('/api/passkeys')
    }

    async deletePasskey(id: string): Promise<void> {
        await this.request(`/api/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' })
    }

    async bind(auth: { initData: string; accessToken: string }): Promise<AuthResponse> {
        const res = await fetchThroughAuthProxy(this.buildUrl('/api/bind'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(auth)
        })

        if (!res.ok) {
            const body = await res.text().catch(() => '')
            const code = parseErrorCode(body)
            const detail = body ? `: ${body}` : ''
            throw new ApiError(`Bind failed: HTTP ${res.status} ${res.statusText}${detail}`, res.status, code, body || undefined)
        }

        return await res.json() as AuthResponse
    }

    getReadStateScope(): string | null {
        try {
            const token = this.getToken?.() ?? this.token
            const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { ns?: unknown }
            if (typeof payload.ns !== 'string') return null
            return JSON.stringify([this.baseUrl ?? window.location.origin, payload.ns])
        } catch { return null }
    }

    async updateSessionReadState(sessionId: string, state: SessionReadStateRequest): Promise<{ readState: SessionReadState }> {
        // `keepalive`: the last of what the page has read is told as the page goes away, and is to arrive.
        return this.request(`/api/sessions/${encodeURIComponent(sessionId)}/read-state`, {
            method: 'PUT', body: JSON.stringify(state), keepalive: true
        })
    }

    async getSessions(): Promise<SessionsResponse> {
        const sample = this.hubClock.beginSample()
        const response = await this.request<SessionsResponse>('/api/sessions')
        if (response.serverTime !== undefined) this.hubClock.observe(response.serverTime, sample)
        return response
    }

    async getScratchlistSessionIds(): Promise<string[]> {
        const response = await this.request<ScratchlistSessionIdsResponse>('/api/sessions/scratchlist-status')
        return response.sessionIds
    }

    async getHealth(): Promise<HubHealthResponse> {
        return await this.request<HubHealthResponse>('/health')
    }

    async searchSessionContent(
        query: string,
        limit: number = 50,
        signal?: AbortSignal,
        sessionIds?: readonly string[]
    ): Promise<SessionContentSearchResponse> {
        const normalizedQuery = query.trim()
        if (sessionIds !== undefined) {
            const normalizedSessionIds = [...new Set(sessionIds.map((sessionId) => sessionId.trim()).filter(Boolean))]
            const chunks = chunkContentSearchSessionIds(normalizedSessionIds)
            if (chunks.length <= 1) {
                return await this.request<SessionContentSearchResponse>(
                    '/api/sessions/content-search',
                    {
                        method: 'POST',
                        signal,
                        body: JSON.stringify({
                            query: normalizedQuery,
                            limit,
                            sessionIds: normalizedSessionIds
                        })
                    }
                )
            }

            const responses = await Promise.all(chunks.map((chunk) => this.request<SessionContentSearchResponse>(
                '/api/sessions/content-search',
                {
                    method: 'POST',
                    signal,
                    body: JSON.stringify({
                        query: normalizedQuery,
                        limit,
                        sessionIds: chunk
                    })
                }
            )))
            return mergeContentSearchResponses(responses, limit)
        }
        const params = new URLSearchParams({ query: normalizedQuery, limit: String(limit) })
        return await this.request<SessionContentSearchResponse>(
            `/api/sessions/content-search?${params.toString()}`,
            { signal }
        )
    }

    async searchSessionContentMatches(
        sessionId: string,
        query: string,
        limit: number = 500,
        signal?: AbortSignal
    ): Promise<SessionContentMatchesResponse> {
        const params = new URLSearchParams({ query: query.trim(), limit: String(limit) })
        return await this.request<SessionContentMatchesResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/content-search?${params.toString()}`,
            { signal }
        )
    }

    async getPushVapidPublicKey(): Promise<PushVapidPublicKeyResponse> {
        return await this.request<PushVapidPublicKeyResponse>('/api/push/vapid-public-key')
    }

    async subscribePushNotifications(payload: PushSubscriptionPayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'POST',
            body: JSON.stringify(payload)
        })
    }

    async syncCodexSession(payload?: CodexDesktopSyncRequest): Promise<CodexDesktopScriptResponse> {
        // 中文注释：当前按钮语义已改为“从 Codex 导入到 Hapi”；这里提交的是本地 transcript 对应的 Codex thread ID 列表。
        return await this.request<CodexDesktopScriptResponse>('/api/codex/sync-session', {
            method: 'POST',
            ...(payload ? { body: JSON.stringify(payload) } : {}),
            timeoutMs: null
        })
    }

    async getCodexSessions(cwd?: string | null, machineId?: string | null): Promise<CodexLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<CodexLocalSessionsResponse>(`/api/codex/sessions${query}`)
    }

    async getPiSessions(cwd?: string | null, machineId?: string | null): Promise<PiLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<PiLocalSessionsResponse>(`/api/pi/sessions${query}`)
    }

    async importPiSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null }): Promise<PiImportSessionsResponse> {
        return await this.request<PiImportSessionsResponse>('/api/pi/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getOpencodeSessions(cwd?: string | null, machineId?: string | null): Promise<OpencodeLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<OpencodeLocalSessionsResponse>(`/api/opencode/sessions${query}`)
    }

    async importOpencodeSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; modelReasoningEffort?: string | null; permissionMode?: PermissionMode }): Promise<OpencodeImportSessionsResponse> {
        return await this.request<OpencodeImportSessionsResponse>('/api/opencode/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getClaudeSessions(cwd?: string | null, machineId?: string | null): Promise<ClaudeLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<ClaudeLocalSessionsResponse>(`/api/claude/sessions${query}`)
    }

    async importClaudeSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null; model?: string | null; effort?: string | null; permissionMode?: PermissionMode }): Promise<ClaudeImportSessionsResponse> {
        return await this.request<ClaudeImportSessionsResponse>('/api/claude/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async getCursorSessions(cwd?: string | null, machineId?: string | null): Promise<CursorLocalSessionsResponse> {
        const params = new URLSearchParams()
        if (cwd?.trim()) params.set('cwd', cwd.trim())
        if (machineId?.trim()) params.set('machineId', machineId.trim())
        const query = params.size ? `?${params.toString()}` : ''
        return await this.request<CursorLocalSessionsResponse>(`/api/cursor/sessions${query}`)
    }

    async importCursorSessions(payload: { sessionIds: string[]; cwd?: string | null; machineId?: string | null }): Promise<CursorImportSessionsResponse> {
        return await this.request<CursorImportSessionsResponse>('/api/cursor/import-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async archiveCodexSession(sessionId: string, machineId?: string | null): Promise<CodexArchiveSessionResponse> {
        // The hub gives the machine 120s to archive it.
        return await this.request<CodexArchiveSessionResponse>('/api/codex/archive-session', {
            method: 'POST',
            body: JSON.stringify({ sessionId, machineId: machineId ?? undefined }),
            timeoutMs: null
        })
    }

    async getCodexDesktopStatus(): Promise<CodexDesktopStatusResponse> {
        return await this.request<CodexDesktopStatusResponse>('/api/codex/status')
    }

    async getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexDuplicateSessionsResponse> {
        // 中文注释：重复会话检测只传本次用户勾选导入的 codexSessionId，避免把未选中的历史会话也纳入提示。
        return await this.request<CodexDuplicateSessionsResponse>('/api/codex/duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): Promise<CodexMergeDuplicateSessionsResponse> {
        // 中文注释：真正执行合并时沿用同一批选中 codexSessionId，保证检测范围与执行范围一致。
        return await this.request<CodexMergeDuplicateSessionsResponse>('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            body: JSON.stringify(payload),
            timeoutMs: null
        })
    }

    async restartCodexDesktop(): Promise<CodexDesktopScriptResponse> {
        // The hub gives the script on the machine 60s.
        return await this.request<CodexDesktopScriptResponse>('/api/codex/restart-desktop', {
            method: 'POST',
            timeoutMs: null
        })
    }

    async unsubscribePushNotifications(payload: PushUnsubscribePayload): Promise<void> {
        await this.request('/api/push/subscribe', {
            method: 'DELETE',
            body: JSON.stringify(payload)
        })
    }

    async setVisibility(payload: VisibilityPayload): Promise<void> {
        // `keepalive`: when the tab hides or the phone locks, the report must survive
        // page suspension so the hub knows the connection is hidden.
        await this.request('/api/visibility', {
            method: 'POST',
            body: JSON.stringify(payload),
            keepalive: true
        })
    }

    async getSession(sessionId: string): Promise<SessionResponse> {
        return await this.request<SessionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`)
    }

    async getSessionExport(
        sessionId: string,
        options?: { force?: boolean; signal?: AbortSignal }
    ): Promise<HapiSessionExportResponse> {
        const query = options?.force ? '?force=true' : ''
        return await this.request<HapiSessionExportResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/export${query}`,
            { signal: options?.signal }
        )
    }

    async getMessages(
        sessionId: string,
        options: {
            beforeSeq?: number | null
            beforeAt?: number | null
            afterSeq?: number | null
            afterAt?: number | null
            untilSeq?: number | null
            untilAt?: number | null
            epoch?: number | null
            limit?: number
        }
    ): Promise<MessagesResponse> {
        const params = new URLSearchParams()
        if (options.beforeAt !== undefined && options.beforeAt !== null) {
            params.set('beforeAt', `${options.beforeAt}`)
        }
        if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
            params.set('beforeSeq', `${options.beforeSeq}`)
        }
        if (options.afterAt !== undefined && options.afterAt !== null) {
            params.set('afterAt', `${options.afterAt}`)
        }
        if (options.afterSeq !== undefined && options.afterSeq !== null) {
            params.set('afterSeq', `${options.afterSeq}`)
        }
        if (options.untilAt !== undefined && options.untilAt !== null) {
            params.set('untilAt', `${options.untilAt}`)
        }
        if (options.untilSeq !== undefined && options.untilSeq !== null) {
            params.set('untilSeq', `${options.untilSeq}`)
        }
        if (options.epoch !== undefined && options.epoch !== null) {
            params.set('epoch', `${options.epoch}`)
        }
        if (options.limit !== undefined && options.limit !== null) {
            params.set('limit', `${options.limit}`)
        }

        const qs = params.toString()
        const url = `/api/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ''}`
        return await this.request<MessagesResponse>(url)
    }

    async getMessageContext(sessionId: string, messageId: string): Promise<MessageContextResponse | null> {
        return await this.request<MessageContextResponse | null>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/context`
        )
    }

    async getGitStatus(sessionId: string): Promise<GitCommandResponse> {
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-status`)
    }

    async getGitDiffNumstat(sessionId: string, staged: boolean): Promise<GitCommandResponse> {
        const params = new URLSearchParams()
        params.set('staged', staged ? 'true' : 'false')
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-numstat?${params.toString()}`)
    }

    async getGitDiffFile(sessionId: string, path: string, staged?: boolean): Promise<GitCommandResponse> {
        const params = new URLSearchParams()
        params.set('path', path)
        if (staged !== undefined) {
            params.set('staged', staged ? 'true' : 'false')
        }
        return await this.request<GitCommandResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/git-diff-file?${params.toString()}`)
    }

    async searchSessionFiles(sessionId: string, query: string, limit?: number, signal?: AbortSignal): Promise<FileSearchResponse> {
        const params = new URLSearchParams()
        if (query) {
            params.set('query', query)
        }
        if (limit !== undefined) {
            params.set('limit', `${limit}`)
        }
        const qs = params.toString()
        return await this.request<FileSearchResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/files${qs ? `?${qs}` : ''}`, { signal })
    }

    async getGeneratedImageBlob(sessionId: string, imageId: string, attempt: number = 0, overrideToken?: string | null): Promise<Blob> {
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = overrideToken !== undefined
            ? (overrideToken ?? (liveToken ?? this.token))
            : (liveToken ?? this.token)
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const url = this.buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}/generated-images/${encodeURIComponent(imageId)}`)
        let res = await fetchThroughAuthProxy(url, { headers })
        // Hub returns ETag + immutable Cache-Control (#927). Default fetch cache stores 200
        // responses so remounts avoid RPC; on 304 the body is empty — read from cache.
        if (res.status === 304) {
            res = await fetchThroughAuthProxy(url, { headers, cache: 'force-cache' })
        }
        if (res.status === 401 && attempt === 0 && this.onUnauthorized) {
            const refreshed = await this.onUnauthorized()
            if (refreshed) {
                this.token = refreshed
                return await this.getGeneratedImageBlob(sessionId, imageId, attempt + 1, refreshed)
            }
        }
        if (!res.ok) {
            throw new ApiError(`HTTP ${res.status}`, res.status, undefined, await res.text().catch(() => undefined))
        }
        return await res.blob()
    }

    async readSessionFile(sessionId: string, path: string, maxBytes?: number): Promise<FileReadResponse> {
        const params = new URLSearchParams()
        params.set('path', path)
        if (maxBytes !== undefined) params.set('maxBytes', String(maxBytes))
        return await this.request<FileReadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`)
    }

    async listSessionDirectory(sessionId: string, path?: string): Promise<ListDirectoryResponse> {
        const params = new URLSearchParams()
        if (path) {
            params.set('path', path)
        }

        const qs = params.toString()
        return await this.request<ListDirectoryResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/directory${qs ? `?${qs}` : ''}`
        )
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<UploadFileResponse> {
        return await this.request<UploadFileResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload`, {
            method: 'POST',
            body: JSON.stringify({ filename, content, mimeType }),
            timeoutMs: null
        })
    }

    async initChunkedUpload(
        sessionId: string,
        payload: InitChunkedUploadRequest,
        options?: { signal?: AbortSignal }
    ): Promise<InitChunkedUploadResponse> {
        return await this.request<InitChunkedUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/uploads`, {
            method: 'POST',
            body: JSON.stringify(payload),
            signal: options?.signal
        })
    }

    async uploadFileChunk(
        sessionId: string,
        uploadId: string,
        index: number,
        chunk: Blob | ArrayBuffer | Uint8Array,
        options?: { signal?: AbortSignal }
    ): Promise<UploadChunkResponse> {
        return await this.request<UploadChunkResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/chunk?index=${index}`,
            {
                method: 'POST',
                headers: { 'content-type': 'application/octet-stream' },
                body: chunk as BodyInit,
                signal: options?.signal,
                // No wait of the page's: the chunk is as long on its way up as the line takes to carry it.
                timeoutMs: null
            }
        )
    }

    async finalizeChunkedUpload(
        sessionId: string,
        uploadId: string,
        options?: { signal?: AbortSignal }
    ): Promise<UploadFileResponse> {
        return await this.request<UploadFileResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/finalize`,
            {
                method: 'POST',
                signal: options?.signal,
                // The hub gives the CLI 60s to write the file out.
                timeoutMs: null
            }
        )
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        return await this.request<AbortChunkedUploadResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/uploads/${encodeURIComponent(uploadId)}/abort`,
            {
                method: 'POST'
            }
        )
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<DeleteUploadResponse> {
        return await this.request<DeleteUploadResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/upload/delete`, {
            method: 'POST',
            body: JSON.stringify({ path })
        })
    }

    async resumeSession(sessionId: string, opts?: { permissionMode?: string }): Promise<string> {
        const response = await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/resume`,
            {
                method: 'POST',
                // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 60s more for it to be ready.
                timeoutMs: null,
                ...(opts?.permissionMode !== undefined && {
                    body: JSON.stringify({ permissionMode: opts.permissionMode })
                })
            }
        )
        return response.sessionId
    }

    async getCursorChatStoreStatus(sessionId: string): Promise<CursorChatStoreStatus> {
        return await this.request<CursorChatStoreStatus>(
            `/api/sessions/${encodeURIComponent(sessionId)}/cursor-chat-store`
        )
    }

    async sendMessage(
        sessionId: string,
        text: string,
        localId?: string | null,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
    ): Promise<void> {
        // No explicit mode: the hub applies its follow-up default. Hubs that do
        // not advertise one reject `default`, so ask those to queue instead.
        const resolvedDeliveryMode = deliveryMode
            ?? (await this.hubSupportsFollowUpDefault() ? 'default' : 'queue')
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            body: JSON.stringify({
                text,
                localId: localId ?? undefined,
                attachments: attachments ?? undefined,
                scheduledAt: scheduledAt ?? undefined,
                deliveryMode: resolvedDeliveryMode,
            })
        })
    }

    async getQueuedState(sessionId: string, localIds: string[]): Promise<QueuedStateResponse> {
        return await this.request<QueuedStateResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/queued-state`,
            {
                method: 'POST',
                body: JSON.stringify({ localIds })
            }
        )
    }

    async cancelMessage(sessionId: string, messageId: string): Promise<CancelMessageResponse> {
        const response = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}`,
            { method: 'DELETE' }
        )
        return response as CancelMessageResponse
    }

    async steerMessage(sessionId: string, messageId: string): Promise<SteerQueuedMessageResponse> {
        const response = await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/steer`,
            { method: 'POST' }
        )
        return response as SteerQueuedMessageResponse
    }

    async retryIndeterminateMessage(sessionId: string, messageId: string): Promise<RetryIndeterminateMessageResponse> {
        return await this.request<RetryIndeterminateMessageResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/retry`,
            { method: 'POST' }
        )
    }

    async abortSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async clearConversation(sessionId: string): Promise<{ sessionId: string }> {
        // The hub gives the agent 120s.
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/clear`, { method: 'POST', timeoutMs: null })
    }

    async implementCodexPlan(sessionId: string, planId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/codex/plan/implement`, {
            // The hub gives the agent 60s.
            method: 'POST', body: JSON.stringify({ planId }), timeoutMs: null
        })
    }

    async branchConversation(sessionId: string, options: BranchConversationRequest): Promise<BranchConversationResponse> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/branch`, {
            // A new session comes out of it: the hub waits up to 90s for the agent's own session to be bound to it.
            method: 'POST', body: JSON.stringify(options), timeoutMs: null
        })
    }

    async forkConversation(sessionId: string, messageLocalId?: string, latestCompleted = false, boundary?: ForkBoundary): Promise<{ sessionId: string }> {
        return await this.request<{ sessionId: string }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
            {
                method: 'POST',
                body: JSON.stringify({
                    ...(latestCompleted ? { latestCompleted: true } : {}),
                    ...(messageLocalId ? { messageLocalId } : {}),
                    ...(boundary ? { boundary } : {})
                }),
                // The hub gives the agent 120s and then up to 90s for the fork's session to be bound.
                timeoutMs: null
            }
        )
    }

    async forkPreview(sessionId: string, intent: 'current' | 'message' | 'rewind', messageLocalId?: string): Promise<ForkPreviewResponse> {
        return await this.request<ForkPreviewResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/fork-preview`,
            {
                method: 'POST',
                body: JSON.stringify({ intent, ...(messageLocalId ? { messageLocalId } : {}) }),
                // Of an archived fork the machine verifies the store first, which the hub gives 120s.
                timeoutMs: null
            }
        )
    }

    async rewindConversation(sessionId: string, messageLocalId: string, boundary?: ForkBoundary): Promise<{ success: true }> {
        return await this.request<{ success: true }>(
            `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
            {
                method: 'POST',
                body: JSON.stringify({ messageLocalId, ...(boundary ? { boundary } : {}) }),
                // The hub gives the agent 120s.
                timeoutMs: null
            }
        )
    }

    async archiveSession(sessionId: string): Promise<void> {
        // The hub gives the agent 30s to acknowledge its end and the runner a 90s budget to prove the process is gone.
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/archive`, {
            method: 'POST',
            body: JSON.stringify({}),
            timeoutMs: 120_000
        })
    }

    async acknowledgeModelError(sessionId: string, eventId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-error/acknowledge`, {
            method: 'POST',
            body: JSON.stringify({ eventId })
        })
    }

    async bridgeModelError(sessionId: string, eventId: string): Promise<{ ok: boolean; reason?: string }> {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/model-error/bridge`
        const tryOnce = async (overrideToken: string | null): Promise<Response> => {
            const headers = new Headers({ 'content-type': 'application/json' })
            const liveToken = this.getToken ? this.getToken() : null
            const authToken = overrideToken ?? liveToken ?? this.token
            if (authToken) {
                headers.set('authorization', `Bearer ${authToken}`)
            }
            return fetchThroughAuthProxy(this.buildUrl(path), {
                method: 'POST',
                headers,
                body: JSON.stringify({ eventId })
            })
        }

        let res = await tryOnce(null)
        if (res.status === 401 && this.onUnauthorized) {
            const refreshed = await this.onUnauthorized()
            if (refreshed) {
                this.token = refreshed
                res = await tryOnce(refreshed)
            }
        }
        if (res.status === 401) {
            throw new Error('Session expired. Please sign in again.')
        }

        const text = await res.text()
        let body: { ok?: boolean; reason?: string; error?: string } | null = null
        try {
            body = text ? JSON.parse(text) as { ok?: boolean; reason?: string; error?: string } : null
        } catch {
            body = null
        }

        if (res.status === 409 && body && typeof body.ok === 'boolean') {
            return { ok: body.ok, reason: body.reason }
        }

        if (!res.ok) {
            const detail = body?.error ?? text
            throw new ApiError(
                `HTTP ${res.status} ${res.statusText}: ${detail}`,
                res.status,
                undefined,
                detail || undefined
            )
        }

        // A 2xx that is not the hub's `{ ok }` envelope never reached the hub:
        // an auth gateway can answer with an HTML sign-in page at status 200.
        // Reporting ok:true there makes SessionChat latch the event as pending,
        // leaving "Bridging…" disabled forever while no CLI request was made.
        if (!body || typeof body.ok !== 'boolean') {
            throw new ApiError(
                `HTTP ${res.status} ${res.statusText}: unexpected bridge response`,
                res.status,
                undefined,
                text || undefined
            )
        }

        return { ok: body.ok, reason: body.reason }
    }

    async setModelErrorAutoBridge(sessionId: string, enabled: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-error/auto-bridge-setting`, {
            method: 'POST',
            body: JSON.stringify({ enabled })
        })
    }

    async reopenSession(sessionId: string): Promise<ReopenSessionResponse> {
        return await this.request<ReopenSessionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/reopen`,
            // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 60s more for it to be ready.
            { method: 'POST', body: JSON.stringify({}), timeoutMs: null }
        )
    }

    /**
     * Migrate a legacy stream-json Cursor session to ACP. See tiann/hapi#824.
     *
     * Refusals (e.g. running session, missing on-disk store, target collision)
     * are returned as structured `{ok: false, reason, message}` outcomes
     * rather than thrown - the UI surfaces the reason to the operator and the
     * underlying state on disk is unchanged.
     *
     * 401s trigger the same onUnauthorized refresh path as the shared
     * `request()` helper so an expired JWT silently re-auths instead of
     * hard-failing the migration dialog (Codex review #34 P2).
     */
    async migrateCursorSessionToAcp(sessionId: string, body: CursorMigrateToAcpRequest = {}): Promise<CursorMigrateOutcome> {
        const path = `/api/sessions/${encodeURIComponent(sessionId)}/migrate-to-acp`
        const tryOnce = async (overrideToken: string | null): Promise<Response> => {
            const headers = new Headers({ 'content-type': 'application/json' })
            const liveToken = this.getToken ? this.getToken() : null
            const authToken = overrideToken ?? liveToken ?? this.token
            if (authToken) {
                headers.set('authorization', `Bearer ${authToken}`)
            }
            return fetchThroughAuthProxy(this.buildUrl(path), { method: 'POST', headers, body: JSON.stringify(body) })
        }

        let res = await tryOnce(null)
        if (res.status === 401 && this.onUnauthorized) {
            const refreshed = await this.onUnauthorized()
            if (refreshed) {
                this.token = refreshed
                res = await tryOnce(refreshed)
            }
        }
        if (res.status === 401) {
            throw new Error('Session expired. Please sign in again.')
        }
        const text = await res.text()
        let parsed: CursorMigrateOutcome | null = null
        try {
            parsed = text ? JSON.parse(text) as CursorMigrateOutcome : null
        } catch {
            parsed = null
        }
        if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
            return parsed
        }
        throw new Error(`HTTP ${res.status} ${res.statusText}: ${text}`)
    }

    async switchSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/switch`, {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permission-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setCollaborationMode(sessionId: string, mode: CodexCollaborationMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/collaboration-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async setModel(
        sessionId: string,
        model: { provider: string; modelId: string } | string | null,
        options?: { effort: string | null }
    ): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model`, {
            method: 'POST',
            body: JSON.stringify(options ? { model, effort: options.effort } : { model })
        })
    }

    async setModelReasoningEffort(sessionId: string, modelReasoningEffort: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/model-reasoning-effort`, {
            method: 'POST',
            body: JSON.stringify({ modelReasoningEffort })
        })
    }

    async setEffort(sessionId: string, effort: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/effort`, {
            method: 'POST',
            body: JSON.stringify({ effort })
        })
    }

    async setServiceTier(sessionId: string, serviceTier: string | null): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/service-tier`, {
            method: 'POST',
            body: JSON.stringify({ serviceTier })
        })
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        modeOrOptions?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | {
            mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan'
            allowTools?: string[]
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
            answers?: Record<string, string[]> | Record<string, { answers: string[] }>
        }
    ): Promise<void> {
        const body = typeof modeOrOptions === 'string' || modeOrOptions === undefined
            ? { mode: modeOrOptions }
            : modeOrOptions
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/approve`, {
            method: 'POST',
            body: JSON.stringify(body)
        })
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        options?: {
            decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
        }
    ): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}/deny`, {
            method: 'POST',
            body: JSON.stringify(options ?? {})
        })
    }

    async getMachines(): Promise<MachinesResponse> {
        return await this.request<MachinesResponse>('/api/machines')
    }

    /** Pass an empty string to clear the custom name and fall back to the hostname. */
    async renameMachine(machineId: string, displayName: string): Promise<void> {
        await this.request(`/api/machines/${encodeURIComponent(machineId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ displayName })
        })
    }

    async getSqliteStorageUsage(): Promise<SqliteStorageUsageResponse> {
        return await this.request<SqliteStorageUsageResponse>('/api/storage/sqlite')
    }

    async getHubSettings(): Promise<HubSettingsResponse> {
        const settings = await this.request<HubSettingsResponse>('/api/hub-settings')
        this.followUpDefaultSupport = Promise.resolve(settings.followUpDefault !== undefined)
        return settings
    }

    /** Hubs before the follow-up default omit `followUpDefault` and reject `deliveryMode: 'default'`. */
    private hubSupportsFollowUpDefault(): Promise<boolean> {
        if (this.followUpDefaultSupport) return this.followUpDefaultSupport
        const probe: Promise<boolean> = this.getHubSettings()
            .then((settings) => settings.followUpDefault !== undefined)
            .catch(() => {
                // Another settings read may have succeeded meanwhile; use it.
                if (this.followUpDefaultSupport !== probe) return this.followUpDefaultSupport ?? false
                // Queue this send; ask again on the next one.
                this.followUpDefaultSupport = null
                return false
            })
        this.followUpDefaultSupport = probe
        return probe
    }

    async updateHubSettings(settings: UpdateHubSettingsRequest): Promise<HubSettingsResponse> {
        return await this.request<HubSettingsResponse>('/api/hub-settings', {
            method: 'PUT',
            body: JSON.stringify(settings)
        })
    }

    async getUsageSummary(
        range: '7d' | '30d' | 'all' = '7d',
        timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    ): Promise<UsageSummaryResponse> {
        const params = new URLSearchParams({
            range,
            timeZone
        })
        return await this.request<UsageSummaryResponse>(`/api/usage/summary?${params.toString()}`)
    }

    async getUsageQuotas(refresh?: boolean): Promise<UsageQuotasResponse> {
        return await this.request<UsageQuotasResponse>(`/api/usage/quotas${refresh ? '?refresh=1' : ''}`)
    }

    async getMachineAgentQuotas(machineId: string, refresh?: boolean): Promise<AgentQuotasResponse> {
        return await this.request<AgentQuotasResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agent-quotas${refresh ? '?refresh=1' : ''}`
        )
    }

    async restartMachineRunner(machineId: string): Promise<{ message: string }> {
        return await this.request<{ message: string }>(
            `/api/machines/${encodeURIComponent(machineId)}/restart-runner`,
            { method: 'POST', body: '{}' }
        )
    }

    async listMachineDirectory(
        machineId: string,
        path: string,
        options?: { includeHidden?: boolean }
    ): Promise<MachineListDirectoryResponse> {
        return await this.request<MachineListDirectoryResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/list-directory`,
            {
                method: 'POST',
                body: JSON.stringify({ path, includeHidden: options?.includeHidden === true })
            }
        )
    }

    async getMachineAgentAvailability(machineId: string): Promise<AgentAvailabilityResponse> {
        return await this.request<AgentAvailabilityResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agent-availability`
        )
    }

    async checkMachinePathsExists(
        machineId: string,
        paths: string[]
    ): Promise<MachinePathsExistsResponse> {
        return await this.request<MachinePathsExistsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/paths/exists`,
            {
                method: 'POST',
                body: JSON.stringify({ paths })
            }
        )
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent?: AgentFlavor,
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: 'fast' | 'standard',
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty'
    ): Promise<SpawnResponse> {
        // A process has to start: the hub gives the spawn 30s (60s for Codex) and then up to 15s for the session to come up.
        return await this.request<SpawnResponse>(`/api/machines/${encodeURIComponent(machineId)}/spawn`, {
            method: 'POST',
            timeoutMs: null,
            body: JSON.stringify({
                directory,
                agent,
                model,
                modelReasoningEffort,
                yolo,
                sessionType,
                worktreeName,
                effort,
                permissionMode,
                serviceTier,
                collaborationMode,
                copilotAgentMode,
                startingMode
            })
        })
    }

    async getMachineAgyModels(
        machineId: string,
        options?: { refresh?: boolean }
    ): Promise<AgyModelsResponse> {
        // Without `refresh` the machine may answer from its cached catalog.
        const query = options?.refresh ? '?refresh=true' : ''
        return await this.request<AgyModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/agy-models${query}`
        )
    }

    async getMachineClaudeModels(machineId: string): Promise<ClaudeModelsResponse> {
        return await this.request<ClaudeModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/claude-models`
        )
    }

    async getMachineDshModels(machineId: string): Promise<DshModelsResponse> {
        return await this.request<DshModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/dsh-models`
        )
    }

    async getMachinePiModels(machineId: string): Promise<PiModelsResponse> {
        return await this.request<PiModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/pi-models`
        )
    }

    async getMachineCodexModels(machineId: string): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/codex-models`
        )
    }

    async getSessionCodexModels(sessionId: string): Promise<CodexModelsResponse> {
        return await this.request<CodexModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/codex-models`
        )
    }

    async getSessionOpencodeModels(sessionId: string): Promise<OpencodeModelsResponse> {
        return await this.request<OpencodeModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/opencode-models`
        )
    }

    async getSessionOpencodeReasoningEffortOptions(sessionId: string): Promise<OpencodeReasoningEffortResponse> {
        return await this.request<OpencodeReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/opencode-reasoning-effort-options`
        )
    }

    async getSessionCursorModels(sessionId: string): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/cursor-models`
        )
    }

    /** Generic Pi session endpoint — replaces per-method wrappers. */
    async callPiEndpoint<T = unknown>(sessionId: string, path: string, init?: RequestInit): Promise<T> {
        return await this.request<T>(
            `/api/sessions/${encodeURIComponent(sessionId)}/pi-${path}`,
            init
        )
    }

    async getMachineCursorModels(machineId: string): Promise<CursorModelsResponse> {
        return await this.request<CursorModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/cursor-models`
        )
    }

    async getMachineOpencodeModelsForCwd(machineId: string, cwd: string): Promise<OpencodeModelsResponse> {
        return await this.request<OpencodeModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/opencode-models?cwd=${encodeURIComponent(cwd)}`
        )
    }

    async getMachineOpencodeModelVariants(machineId: string, cwd?: string | null): Promise<OpencodeModelVariantsResponse> {
        return await this.request<OpencodeModelVariantsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/opencode-model-variants${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''}`
        )
    }

    async getMachineGrokModelsForCwd(machineId: string, cwd: string): Promise<GrokModelsResponse> {
        return await this.request<GrokModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/grok-models?cwd=${encodeURIComponent(cwd)}`
        )
    }

    async getMachineCopilotModelsForCwd(machineId: string, cwd: string): Promise<CopilotModelsResponse> {
        return await this.request<CopilotModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/copilot-models?cwd=${encodeURIComponent(cwd)}`
        )
    }

    async getMachineKimiModelsForCwd(machineId: string, cwd: string): Promise<KimiModelsResponse> {
        return await this.request<KimiModelsResponse>(
            `/api/machines/${encodeURIComponent(machineId)}/kimi-models?cwd=${encodeURIComponent(cwd)}`
        )
    }

    async getSessionKimiModels(sessionId: string): Promise<KimiModelsResponse> {
        return await this.request<KimiModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/kimi-models`
        )
    }

    async getSessionDshModels(sessionId: string): Promise<DshModelsResponse> {
        return await this.request<DshModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/dsh-models`
        )
    }

    async getSessionGrokModels(sessionId: string): Promise<GrokModelsResponse> {
        return await this.request<GrokModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/grok-models`
        )
    }

    async getSessionCopilotModels(sessionId: string): Promise<CopilotModelsResponse> {
        return await this.request<CopilotModelsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/copilot-models`
        )
    }

    async setCopilotAgentMode(sessionId: string, mode: CopilotAgentMode): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/copilot-agent-mode`, {
            method: 'POST',
            body: JSON.stringify({ mode })
        })
    }

    async getSessionCopilotReasoningEffortOptions(sessionId: string): Promise<CopilotReasoningEffortResponse> {
        return await this.request<CopilotReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/copilot-reasoning-effort-options`
        )
    }

    async getSessionKimiReasoningEffortOptions(sessionId: string): Promise<KimiReasoningEffortResponse> {
        return await this.request<KimiReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/kimi-reasoning-effort-options`
        )
    }

    async getSessionGrokReasoningEffortOptions(sessionId: string): Promise<GrokReasoningEffortResponse> {
        return await this.request<GrokReasoningEffortResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/grok-reasoning-effort-options`
        )
    }

    async getSlashCommands(sessionId: string): Promise<SlashCommandsResponse> {
        return await this.request<SlashCommandsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/slash-commands`
        )
    }

    async getSkills(sessionId: string): Promise<SkillsResponse> {
        return await this.request<SkillsResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/skills`
        )
    }

    async renameSession(sessionId: string, name: string | undefined, titleLocked?: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ name, titleLocked })
        })
    }

    async setSessionTranslateInput(sessionId: string, enabled: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ translateInput: enabled })
        })
    }

    async getFeatures(): Promise<{
        githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
        prChipDisplay: import('@hapi/protocol').PrChipDisplayProfile
        inputTranslation?: { available: boolean }
    }> {
        return await this.request('/api/features')
    }

    async patchFeatures(patch: { githubPrAwareness?: boolean }): Promise<{
        githubPrAwareness: { enabled: boolean; source: 'env' | 'file' | 'default' }
        prChipDisplay: import('@hapi/protocol').PrChipDisplayProfile
        inputTranslation?: { available: boolean }
    }> {
        return await this.request('/api/features', {
            method: 'PATCH',
            body: JSON.stringify(patch)
        })
    }

    async setSessionExternalRefs(
        sessionId: string,
        externalRefs: import('@/types/api').ExternalRef[]
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs`, {
            method: 'PUT',
            body: JSON.stringify({ externalRefs })
        })
    }

    async upsertSessionExternalRef(
        sessionId: string,
        ref: import('@/types/api').ExternalRef
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs/upsert`, {
            method: 'POST',
            body: JSON.stringify({ ref })
        })
    }

    async removePrimarySessionExternalRef(
        sessionId: string
    ): Promise<{ ok: true; externalRefs: import('@/types/api').ExternalRef[] }> {
        return await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/external-refs/remove-primary`, {
            method: 'POST'
        })
    }

    async suggestSessionTitle(sessionId: string): Promise<SessionTitleSuggestionResponse> {
        return await this.request<SessionTitleSuggestionResponse>(
            `/api/sessions/${encodeURIComponent(sessionId)}/title-suggestion`,
            { method: 'POST' }
        )
    }

    async updateSessionSummary(sessionId: string, text: string, titleLocked?: boolean): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/summary`, {
            method: 'PATCH',
            body: JSON.stringify({ text, titleLocked })
        })
    }

    async setSessionPinMode(sessionId: string, mode: 'none' | 'project' | 'global'): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/pin`, {
            method: 'PUT',
            body: JSON.stringify({ mode })
        })
    }

    async clearStaleSessionJob(sessionId: string, job: AttachedJob): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}/jobs/${encodeURIComponent(job.key)}/clear-stale`, {
            method: 'POST', body: JSON.stringify({ runId: job.runId, startedAt: job.startedAt, heartbeatAt: job.heartbeatAt })
        })
    }

    async deleteSession(sessionId: string): Promise<void> {
        await this.request(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'DELETE'
        })
    }

    /*
     * Scratchlist v2 (tiann/hapi#893).
     *
     * The hub is the durable store; localStorage is demoted to an
     * offline cache. Mutations return the canonical entry so optimistic
     * updates can reconcile with the hub-stamped `updatedAt`.
     */

    async getScratchlist(sessionId: string): Promise<{
        entries: Array<{
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }>
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`
        )
    }

    async uploadScratchlistAttachment(
        sessionId: string,
        filename: string,
        content: string,
        mimeType: string
    ): Promise<{
        success: boolean
        attachment?: import('@hapi/protocol').ScratchlistAttachmentMetadata
        error?: string
        code?: string
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/upload`,
            {
                method: 'POST',
                body: JSON.stringify({ filename, content, mimeType }),
                // No wait of the page's: the file is as long on its way up as the line takes to carry it.
                timeoutMs: null
            }
        )
    }

    async fetchScratchlistAttachmentBlob(sessionId: string, attachmentId: string): Promise<Blob> {
        const headers = new Headers()
        const liveToken = this.getToken ? this.getToken() : null
        const authToken = liveToken ?? this.token
        if (authToken) {
            headers.set('authorization', `Bearer ${authToken}`)
        }
        const response = await fetchThroughAuthProxy(
            this.buildUrl(
                `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`
            ),
            { headers }
        )
        if (!response.ok) {
            throw new ApiError(`Failed to fetch scratchlist attachment (${response.status})`, response.status)
        }
        return await response.blob()
    }

    async deleteScratchlistAttachment(sessionId: string, attachmentId: string): Promise<void> {
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/attachments/${encodeURIComponent(attachmentId)}`,
            { method: 'DELETE' }
        )
    }

    async createScratchlistEntry(
        sessionId: string,
        body: {
            text: string
            entryId?: string
            createdAt?: number
            attachments?: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist`,
            {
                method: 'POST',
                body: JSON.stringify(body)
            }
        )
    }

    async updateScratchlistEntry(
        sessionId: string,
        entryId: string,
        text: string
    ): Promise<{
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    }> {
        return await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            {
                method: 'PUT',
                body: JSON.stringify({ text })
            }
        )
    }

    async deleteScratchlistEntry(sessionId: string, entryId: string): Promise<void> {
        await this.request(
            `/api/sessions/${encodeURIComponent(sessionId)}/scratchlist/${encodeURIComponent(entryId)}`,
            { method: 'DELETE' }
        )
    }

    async fetchVoiceToken(options?: { customAgentId?: string; customApiKey?: string; voiceId?: string }): Promise<{
        allowed: boolean
        token?: string
        agentId?: string
        error?: string
    }> {
        return await this.request('/api/voice/token', {
            method: 'POST',
            body: JSON.stringify(options || {})
        })
    }

    async fetchVoices(): Promise<{ voices: Array<{ id: string; name: string; previewUrl: string; category: string }> }> {
        return await this.request('/api/voice/voices')
    }

    async sendVoiceTelemetry(event: {
        stage: string
        message: string
        sessionId?: string
        voiceId?: string
        language?: string
        details?: Record<string, unknown>
    }): Promise<void> {
        await this.request('/api/voice/telemetry', {
            method: 'POST',
            body: JSON.stringify(event)
        })
    }

    /** Return the current auth token (for WebSocket query-param auth). */
    getAuthToken(): string | null {
        return this.getToken ? this.getToken() : this.token
    }

    async fetchVoiceBackend(): Promise<{ backend: string | null; backends: string[] }> {
        return await this.request('/api/voice/backend')
    }

    async fetchTranscriptionProviders(): Promise<{ providers: TranscriptionProviderInfo[] }> {
        return await this.request('/api/voice/transcription/providers')
    }

    async fetchTranscriptionCredentials(): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials')
    }

    async updateTranscriptionCredentials(
        update: TranscriptionCredentialsUpdate
    ): Promise<TranscriptionCredentialStatus> {
        return await this.request('/api/voice/transcription/credentials', {
            method: 'PUT',
            body: JSON.stringify(update),
        })
    }

    async transcribeVoice(options: {
        file: File
        provider: TranscriptionProvider
        mode: TranscriptionMode
        language?: string
    }): Promise<{ text: string; language?: string }> {
        const form = new FormData()
        form.set('file', options.file)
        form.set('provider', options.provider)
        form.set('mode', options.mode)
        if (options.language) form.set('language', options.language)
        // No wait of the page's for the recording on its way up; the hub then gives the provider 120s.
        return await this.request('/api/voice/transcription', { method: 'POST', body: form, timeoutMs: null })
    }

    async fetchRealtimeTranscriptionToken(
        provider: 'openai' | 'elevenlabs' | 'deepgram',
        language?: string,
        signal?: AbortSignal
    ): Promise<{ token: string }> {
        return await this.request('/api/voice/transcription/realtime-token', {
            method: 'POST',
            signal,
            body: JSON.stringify({ provider, language })
        })
    }

    async fetchQwenToken(): Promise<{
        allowed: boolean
        wsUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/qwen-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }

    async fetchGeminiToken(): Promise<{
        allowed: boolean
        apiKey?: string
        wsUrl?: string
        baseUrl?: string
        error?: string
    }> {
        return await this.request('/api/voice/gemini-token', {
            method: 'POST',
            body: JSON.stringify({})
        })
    }
}
