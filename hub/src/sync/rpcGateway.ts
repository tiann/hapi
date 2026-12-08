import { randomUUID } from 'node:crypto'
import type { AgentFlavor, CodexCollaborationMode, CopilotAgentMode, PermissionMode } from '@hapi/protocol/types'
import {
    CONTROL_RPC_TIMEOUT_MS,
    DEFAULT_RPC_TIMEOUT_MS,
    getSessionStopPreparationMethod,
    LARGE_TRANSFER_RPC_TIMEOUT_MS,
    LIST_RPC_TIMEOUT_MS,
    PERMISSION_REQUEST_NOT_FOUND_MESSAGE,
    RPC_METHODS,
    type SessionStopPreparationLease
} from '@hapi/protocol/rpcMethods'
import {
    UsageQueryResultSchema,
    UsageQuerySettingsResponseSchema,
    type UsageQueryAgent,
    type UsageQueryAgentSettings,
    type UsageQueryResult,
    type UsageQuerySettingsResponse,
    type UsageQueryTemplate
} from '@hapi/protocol/usageQuery'
import {
    ArchiveCodexSessionRpcResponseSchema,
    AgentAvailabilityResponseSchema,
    AgentQuotasResponseSchema,
    CursorChatStoreStatusSchema,
    ListCodexSessionsRpcResponseSchema,
    ListOpencodeSessionsRpcResponseSchema,
    ListPiSessionsRpcResponseSchema,
    PrepareCursorImportRpcResponseSchema
} from '@hapi/protocol/apiTypes'
import type { PrepareCursorImportRpcResponse } from '@hapi/protocol/apiTypes'
import { ListLocalSessionsRpcResponseSchema } from '@hapi/protocol/localTranscript'
import type { ListLocalSessionsRpcResponse, LocalSessionFlavor } from '@hapi/protocol/localTranscript'
import type {
    AbortChunkedUploadResponse,
    AgyModelsResponse,
    ClaudeModelsResponse,
    AgentAvailabilityResponse,
    AgentQuotasResponse,
    CodexModelSummary,
    CodexModelsResponse,
    CommandResponse,
    CursorModelSummary,
    CursorModelsResponse,
    CursorChatStoreStatus,
    DeleteUploadResponse,
    DirectoryEntry,
    DshModelsResponse,
    FileReadResponse,
    GeneratedImageResponse,
    ImplementCodexPlanResult,
    InitChunkedUploadRequest,
    InitChunkedUploadResponse,
    CopilotModelsResponse,
    CopilotReasoningEffortResponse,
    GrokModelsResponse,
    KimiModelsResponse,
    KimiReasoningEffortResponse,
    GrokReasoningEffortResponse,
    ListDirectoryResponse,
    ListCodexSessionsRpcResponse,
    ListPiSessionsRpcResponse,
    ListOpencodeSessionsRpcResponse,
    ArchiveCodexSessionRpcResponse,
    OpencodeModelsResponse,
    OpencodeModelSummary,
    OpencodeModelVariantsResponse,
    OpencodeReasoningEffortResponse,
    PathExistsResponse,
    PiModelsResponse,
    SlashCommandsResponse,
    StatFilesResponse,
    UploadChunkResponse,
    UploadFileResponse,
    WorkspaceReadFileRequest,
    WorkspaceListDirectoryRequest,
    WorkspaceStatFilesRequest,
    WorkspaceGitStatusRequest,
    WorkspaceGitDiffNumstatRequest,
    WorkspaceGitDiffFileRequest,
    WorkspaceRipgrepRequest
} from '@hapi/protocol/apiTypes'
import type { Server } from 'socket.io'
import type { RpcRegistry } from '../socket/rpcRegistry'

const MODEL_LIST_RPC_TIMEOUT_MS = 120_000
// Codex can spend 30s awaiting startup after preflight and process creation.
const CODEX_SPAWN_RPC_TIMEOUT_MS = 60_000
const UPLOAD_CHUNK_RPC_TIMEOUT_MS = 60_000

export class RunnerStopRpcError extends Error {
    constructor(readonly timedOut: boolean, cause: unknown) {
        super('Runner stop acknowledgement was not received', { cause })
        this.name = 'RunnerStopRpcError'
    }
}

/**
 * tiann/hapi#916: thrown by {@link RpcGateway.rpcCall} when the target CLI is
 * unreachable (handler not registered or socket disconnected). Callers can
 * narrow on this to treat "CLI gone" as a benign condition (e.g. archive
 * still succeeds at the hub level) without swallowing real RPC errors like
 * timeouts or protocol failures.
 */
export class RpcTargetMissingError extends Error {
    readonly code: 'handler-not-registered' | 'socket-disconnected'
    readonly method: string

    constructor(method: string, reason: 'handler-not-registered' | 'socket-disconnected') {
        super(reason === 'handler-not-registered'
            ? `RPC handler not registered: ${method}`
            : `RPC socket disconnected: ${method}`)
        this.name = 'RpcTargetMissingError'
        this.code = reason
        this.method = method
    }
}

/**
 * The CLI no longer has this permission request pending — most often because
 * it was already answered, or canceled on the agent side (e.g. Claude Code
 * sent a control_cancel_request for it) before this answer arrived.
 */
export class PermissionRequestNotFoundError extends Error {
    constructor(requestId: string) {
        super(`Permission request is no longer active: ${requestId}`)
        this.name = 'PermissionRequestNotFoundError'
    }
}

/**
 * The target socket accepted the RPC frame but never acknowledged it within
 * the deadline — most often a CLI whose socket is still registered and
 * transport-alive but no longer processing events (e.g. a wedged event loop).
 * Distinct from {@link RpcTargetMissingError}: there the hub knows up front
 * that nobody can answer, here the hub can only learn it by waiting out the
 * deadline. Callers can narrow on this to respond with honest semantics
 * (e.g. HTTP 504) instead of a generic 500.
 */
export class RpcTimeoutError extends Error {
    readonly method: string
    readonly timeoutMs: number

    constructor(method: string, timeoutMs: number) {
        super(`RPC timed out after ${Math.round(timeoutMs / 1000)}s without an ack: ${method}`)
        this.name = 'RpcTimeoutError'
        this.method = method
        this.timeoutMs = timeoutMs
    }
}

export class RpcCancelledError extends Error {
    readonly method: string

    constructor(method: string) {
        super(`RPC cancelled: ${method}`)
        this.name = 'RpcCancelledError'
        this.method = method
    }
}

export class PermissionResponseRejectedError extends Error {}

function assertPermissionResponseAccepted(response: unknown, requestId: string): void {
    if (!response || typeof response !== 'object') return
    const error = (response as Record<string, unknown>).error
    if (error === PERMISSION_REQUEST_NOT_FOUND_MESSAGE) throw new PermissionRequestNotFoundError(requestId)
    if (typeof error === 'string') throw new PermissionResponseRejectedError(error)
}

export type RpcCommandResponse = CommandResponse
export type FileSearchOptions = {
    query: string
    limit: number
}
export type RpcReadFileResponse = FileReadResponse
export type RpcGeneratedImageResponse = GeneratedImageResponse
export type RpcUploadFileResponse = UploadFileResponse
export type RpcDeleteUploadResponse = DeleteUploadResponse
export type RpcDirectoryEntry = DirectoryEntry
export type RpcListDirectoryResponse = ListDirectoryResponse
export type RpcStatFilesResponse = StatFilesResponse
export type RpcPathExistsResponse = PathExistsResponse
export type RpcCodexModel = CodexModelSummary
export type RpcListCodexModelsResponse = CodexModelsResponse
export type RpcListCodexSessionsResponse = ListCodexSessionsRpcResponse
export type RpcListPiSessionsResponse = ListPiSessionsRpcResponse
export type RpcListOpencodeSessionsResponse = ListOpencodeSessionsRpcResponse
export type RpcArchiveCodexSessionResponse = ArchiveCodexSessionRpcResponse
export type RpcCursorModel = CursorModelSummary
export type RpcListCursorModelsResponse = CursorModelsResponse
export type RpcCursorChatStoreStatus = CursorChatStoreStatus
export type RpcOpencodeModel = OpencodeModelSummary
export type RpcListOpencodeModelsResponse = OpencodeModelsResponse
export type RpcListOpencodeModelVariantsResponse = OpencodeModelVariantsResponse
export type RpcListGrokModelsResponse = GrokModelsResponse
export type RpcListCopilotModelsResponse = CopilotModelsResponse
export type RpcListKimiModelsResponse = KimiModelsResponse
export type RpcListGrokReasoningEffortOptionsResponse = GrokReasoningEffortResponse
export type RpcListOpencodeReasoningEffortOptionsResponse = OpencodeReasoningEffortResponse
export type RpcListAgyModelsResponse = AgyModelsResponse
export type RpcListDshModelsResponse = DshModelsResponse
export type RpcListPiModelsResponse = PiModelsResponse
export type RpcListClaudeModelsResponse = ClaudeModelsResponse
export type RpcUsageQuerySettingsResponse = UsageQuerySettingsResponse
export type RpcUsageQueryResult = UsageQueryResult

/**
 * Tuning knobs for the RPC stall watchdog.
 */
export interface RpcStallWatchdogOptions {
    /** Ack timeout for the liveness probe RPC (default 10s). */
    probeTimeoutMs?: number
    /** Minimum spacing between probes on the same socket (default 30s). */
    probeCooldownMs?: number
    /** Escape hatch for tests and operators (default enabled). */
    enabled?: boolean
    /** Clock for cooldown bookkeeping (default Date.now). */
    now?: () => number
}

export class RpcGateway {
    private readonly probeLastRanAt = new Map<string, number>()
    private readonly probesInFlight = new Set<string>()

    constructor(
        private readonly io: Server,
        private readonly rpcRegistry: RpcRegistry,
        private readonly stallWatchdog: RpcStallWatchdogOptions = {}
    ) {
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        mode?: PermissionMode,
        allowTools?: string[],
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        answers?: Record<string, string[]> | Record<string, { answers: string[] }>
    ): Promise<void> {
        const response = await this.sessionRpc(sessionId, RPC_METHODS.Permission, {
            id: requestId,
            approved: true,
            mode,
            allowTools,
            decision,
            answers
        }, CONTROL_RPC_TIMEOUT_MS)
        assertPermissionResponseAccepted(response, requestId)
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    ): Promise<void> {
        const response = await this.sessionRpc(sessionId, RPC_METHODS.Permission, {
            id: requestId,
            approved: false,
            decision
        }, CONTROL_RPC_TIMEOUT_MS)
        assertPermissionResponseAccepted(response, requestId)
    }

    /** `timeoutMs` bounds the wait for the CLI's acknowledgement; control ops default to 10s. */
    async abortSession(sessionId: string, timeoutMs: number = CONTROL_RPC_TIMEOUT_MS): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Abort, { reason: 'User aborted via Telegram Bot' }, timeoutMs)
    }

    async switchSession(sessionId: string, to: 'remote' | 'local'): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Switch, { to }, CONTROL_RPC_TIMEOUT_MS)
    }

    async requestSessionConfig(
        sessionId: string,
        config: {
            permissionMode?: PermissionMode
            model?: { provider: string; modelId: string } | string | null
            modelReasoningEffort?: string | null
            effort?: string | null
            collaborationMode?: CodexCollaborationMode
            copilotAgentMode?: CopilotAgentMode
            autoBridgeTransientModelErrors?: boolean
        }
    ): Promise<unknown> {
        return await this.sessionRpc(sessionId, RPC_METHODS.SetSessionConfig, config)
    }

    async killSession(sessionId: string, options: {
        prepareOnly?: boolean; expectedMachineId?: string; expectedPid?: number; expectedProcessStartMarker?: string; preparationLease?: SessionStopPreparationLease
    } = {}): Promise<{ pid?: number; machineId?: string; processStartMarker?: string; preparationLease?: SessionStopPreparationLease }> {
        let method: string = RPC_METHODS.KillSession
        if (options.prepareOnly) {
            if (!options.expectedMachineId || !options.expectedPid || !options.expectedProcessStartMarker) {
                throw new Error('Process shutdown preparation requires machine and process generation')
            }
            method = getSessionStopPreparationMethod(options.expectedMachineId, options.expectedPid)
        }
        const result = await this.sessionRpc(sessionId, method, options)
        if (result && typeof result === 'object' && ('error' in result || ('success' in result && result.success === false))) {
            throw new Error(typeof (result as { error?: unknown }).error === 'string'
                ? (result as { error: string }).error : 'Session shutdown was not confirmed')
        }
        if (!result || typeof result !== 'object') return {}
        const pid = (result as { pid?: unknown }).pid
        const processStartMarker = (result as { processStartMarker?: unknown }).processStartMarker
        const preparationLease = (result as { preparationLease?: SessionStopPreparationLease }).preparationLease
        const machineId = (result as { machineId?: unknown }).machineId
        return {
            ...(typeof pid === 'number' ? { pid } : {}),
            ...(typeof processStartMarker === 'string' ? { processStartMarker } : {}),
            ...(preparationLease ? { preparationLease } : {}),
            ...(typeof machineId === 'string' ? { machineId } : {}),
        }
    }

    async stopRunnerSession(
        machineId: string,
        sessionId: string,
        opts?: { processStartMarker?: string; timeoutMs?: number }
    ): Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'> {
        const timeoutMs = opts?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
        const started = performance.now()
        let result: unknown
        try {
            result = await this.machineRpc(machineId, RPC_METHODS.StopSession, {
                sessionId,
                ...(opts?.processStartMarker ? { processStartMarker: opts.processStartMarker } : {}),
            }, timeoutMs)
        } catch (error) {
            if (error instanceof RpcTargetMissingError) throw error
            // Ack timeout does not cancel the remote stop. Preserve uncertainty
            // instead of claiming that the process is definitely still alive.
            throw new RunnerStopRpcError(performance.now() - started >= timeoutMs, error)
        }
        const status = result && typeof result === 'object' ? (result as { status?: unknown }).status : undefined
        if (status === 'stopped' || status === 'already_gone' || status === 'still_alive' || status === 'unknown') return status
        throw new Error('Unexpected stop-session response')
    }

    async handoffSessionToLocal(sessionId: string): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.HandoffLocal, {})
    }

    async bridgeModelError(
        sessionId: string,
        payload: {
            eventId: string
            atTs: number
            kind: string
            rawSnippet: string
            lastUserMessage?: string
            priorAssistantClaimsDone: boolean
            transient: boolean
            bridgedForEventId?: string
            retriedAndFailed?: boolean
            supersededByUserTurn?: boolean
            bridgeable?: boolean
        }
    ): Promise<{ ok: boolean; reason?: string }> {
        return await this.sessionRpc(sessionId, RPC_METHODS.BridgeModelError, payload) as {
            ok: boolean
            reason?: string
        }
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent: AgentFlavor = 'claude',
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        resumeSessionId?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: string,
        existingSessionId?: string,
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty',
        // Hub session id for this spawn (preallocated stub or reopen). Runner
        // stamps `--existing-session-id` or `--hapi-session-id` by flavor; the
        // latter is adopt-stub (create/getOrCreate with id), not reopen.
        forkSession?: boolean,
        /** Fresh machine-spawn stub — distinct from reopen existingSessionId. */
        reservedSessionId?: string,
        /** Claude: resume the spawned child truncated to this entry uuid. */
        resumeSessionAt?: string
    ): Promise<
        | { type: 'success'; sessionId: string }
        | {
            type: 'error'
            message: string
            code?: 'agent_unavailable' | 'outside_workspace_roots'
            agent?: AgentFlavor
            /** Explicit false = no OS child; stub safe to delete (#1911 B3). */
            childStarted?: boolean
        }
    > {
        try {
            const result = await this.machineRpc(
                machineId,
                RPC_METHODS.SpawnHappySession,
                {
                    type: 'spawn-in-directory',
                    directory,
                    agent,
                    model,
                    modelReasoningEffort,
                    yolo,
                    sessionType,
                    worktreeName,
                    resumeSessionId,
                    effort,
                    permissionMode,
                    serviceTier,
                    existingSessionId,
                    reservedSessionId,
                    // Local HTTP / tracking may still read sessionId; prefer
                    // reserved stub id, then reopen id.
                    sessionId: reservedSessionId ?? existingSessionId,
                    collaborationMode,
                    copilotAgentMode,
                    startingMode,
                    forkSession: forkSession === true,
                    resumeSessionAt
                },
                agent === 'codex' ? CODEX_SPAWN_RPC_TIMEOUT_MS : DEFAULT_RPC_TIMEOUT_MS
            )
            if (result && typeof result === 'object') {
                const obj = result as Record<string, unknown>
                if (obj.type === 'success' && typeof obj.sessionId === 'string') {
                    return { type: 'success', sessionId: obj.sessionId }
                }
                if (obj.type === 'error' && typeof obj.errorMessage === 'string') {
                    const code = obj.code === 'agent_unavailable' || obj.code === 'outside_workspace_roots'
                        ? obj.code
                        : undefined
                    const unavailableAgent = typeof obj.agent === 'string' ? obj.agent as AgentFlavor : undefined
                    const childStarted = obj.childStarted === false ? false : undefined
                    return {
                        type: 'error',
                        message: obj.errorMessage,
                        ...(code ? { code } : {}),
                        ...(unavailableAgent ? { agent: unavailableAgent } : {}),
                        ...(childStarted === false ? { childStarted: false } : {}),
                    }
                }
                if (obj.type === 'requestToApproveDirectoryCreation' && typeof obj.directory === 'string') {
                    return {
                        type: 'error',
                        message: `Directory creation requires approval: ${obj.directory}`,
                        childStarted: false,
                    }
                }
                if (typeof obj.error === 'string') {
                    return { type: 'error', message: obj.error }
                }
                if (obj.type !== 'success' && typeof obj.message === 'string') {
                    return { type: 'error', message: obj.message }
                }
            }
            const details = typeof result === 'string'
                ? result
                : (() => {
                    try {
                        return JSON.stringify(result)
                    } catch {
                        return String(result)
                    }
                })()
            return { type: 'error', message: `Unexpected spawn result: ${details}` }
        } catch (error) {
            // Ambiguous: the machine RPC may have started a child before failing.
            // Do not claim childStarted: false — hub keeps the stub.
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
    }

    async listMachineDirectory(machineId: string, path: string, includeHidden?: boolean): Promise<RpcListDirectoryResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListMachineDirectory, { path, includeHidden }) as RpcListDirectoryResponse | unknown
        if (!result || typeof result !== 'object') {
            return { success: false, error: 'Unexpected list-directory result' }
        }
        return result as RpcListDirectoryResponse
    }

    async getAgentAvailability(machineId: string): Promise<AgentAvailabilityResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.AgentAvailability, {})
        return AgentAvailabilityResponseSchema.parse(result)
    }

    async getUsageQuerySettings(machineId: string, agent: UsageQueryAgent): Promise<RpcUsageQuerySettingsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.UsageQueryGetSettings, { agent })
        return UsageQuerySettingsResponseSchema.parse(result)
    }

    async saveUsageQuerySettings(
        machineId: string,
        agent: UsageQueryAgent,
        settings: UsageQueryAgentSettings
    ): Promise<RpcUsageQuerySettingsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.UsageQuerySaveSettings, {
            agent,
            ...settings
        })
        return UsageQuerySettingsResponseSchema.parse(result)
    }

    async testUsageQueryTemplate(
        machineId: string,
        agent: UsageQueryAgent,
        template: UsageQueryTemplate
    ): Promise<RpcUsageQueryResult> {
        const result = await this.machineRpc(machineId, RPC_METHODS.UsageQueryTest, { agent, template })
        return UsageQueryResultSchema.parse(result)
    }

    async queryUsage(
        machineId: string,
        agent: UsageQueryAgent,
        force = false
    ): Promise<RpcUsageQueryResult> {
        const result = await this.machineRpc(machineId, RPC_METHODS.UsageQuery, { agent, force })
        return UsageQueryResultSchema.parse(result)
    }

    async getAgentQuotas(machineId: string, options?: { refresh?: boolean }): Promise<AgentQuotasResponse> {
        const params = options?.refresh ? { refresh: true } : {}
        const result = await this.machineRpc(machineId, RPC_METHODS.AgentQuotas, params, 20_000)
        return AgentQuotasResponseSchema.parse(result)
    }

    async checkPathsExist(machineId: string, paths: string[]): Promise<PathExistsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.PathExists, { paths }) as RpcPathExistsResponse | unknown
        if (!result || typeof result !== 'object') {
            throw new Error('Unexpected path-exists result')
        }

        const existsValue = (result as RpcPathExistsResponse).exists
        if (!existsValue || typeof existsValue !== 'object') {
            throw new Error('Unexpected path-exists result')
        }

        const exists: Record<string, boolean> = {}
        for (const [key, value] of Object.entries(existsValue)) {
            exists[key] = value === true
        }
        const outsideWorkspaceRoots = Array.isArray((result as RpcPathExistsResponse).outsideWorkspaceRoots)
            ? (result as RpcPathExistsResponse).outsideWorkspaceRoots?.filter((path): path is string => typeof path === 'string')
            : undefined
        return {
            exists,
            ...(outsideWorkspaceRoots?.length ? { outsideWorkspaceRoots } : {}),
        }
    }

    async getCursorChatStoreStatus(
        machineId: string,
        workspacePath: string,
        cursorSessionId: string,
        homeDir?: string
    ): Promise<RpcCursorChatStoreStatus> {
        const result = await this.machineRpc(
            machineId,
            RPC_METHODS.CursorChatStoreStatus,
            { workspacePath, cursorSessionId, homeDir }
        )
        return CursorChatStoreStatusSchema.parse(result)
    }

    async stopRunner(machineId: string): Promise<void> {
        await this.machineRpc(machineId, RPC_METHODS.StopRunner, {})
    }

    async getGitStatus(sessionId: string, cwd?: string): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.GitStatus, { cwd }) as RpcCommandResponse
    }

    async getGitDiffNumstat(sessionId: string, options: { cwd?: string; staged?: boolean }): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.GitDiffNumstat, options) as RpcCommandResponse
    }

    async getGitDiffFile(sessionId: string, options: { cwd?: string; filePath: string; staged?: boolean }): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.GitDiffFile, options) as RpcCommandResponse
    }

    async readSessionFile(sessionId: string, path: string, options?: { maxBytes?: number }): Promise<RpcReadFileResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ReadFile, { path, ...options }) as RpcReadFileResponse
    }

    async readGeneratedImage(
        sessionId: string,
        imageId: string,
        options?: { signal?: AbortSignal }
    ): Promise<RpcGeneratedImageResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ReadGeneratedImage,
            { id: imageId },
            LARGE_TRANSFER_RPC_TIMEOUT_MS,
            options?.signal
        ) as RpcGeneratedImageResponse
    }

    async listDirectory(sessionId: string, path: string): Promise<RpcListDirectoryResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListDirectory, { path }) as RpcListDirectoryResponse
    }

    async statFiles(sessionId: string, paths: string[]): Promise<RpcStatFilesResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.StatFiles, { paths }) as RpcStatFilesResponse
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<RpcUploadFileResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.UploadFile,
            { sessionId, filename, content, mimeType },
            LARGE_TRANSFER_RPC_TIMEOUT_MS
        ) as RpcUploadFileResponse
    }

    async initChunkedUpload(sessionId: string, request: InitChunkedUploadRequest): Promise<InitChunkedUploadResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.UploadInit, { sessionId, ...request }) as InitChunkedUploadResponse
    }

    async uploadFileChunk(sessionId: string, uploadId: string, index: number, content: string): Promise<UploadChunkResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.UploadChunk,
            { sessionId, uploadId, index, content },
            UPLOAD_CHUNK_RPC_TIMEOUT_MS
        ) as UploadChunkResponse
    }

    async finalizeChunkedUpload(sessionId: string, uploadId: string): Promise<RpcUploadFileResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.UploadFinalize,
            { sessionId, uploadId },
            UPLOAD_CHUNK_RPC_TIMEOUT_MS
        ) as RpcUploadFileResponse
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.UploadAbort, { sessionId, uploadId }) as AbortChunkedUploadResponse
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<RpcDeleteUploadResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.DeleteUpload, { sessionId, path }) as RpcDeleteUploadResponse
    }

    async readWorkspaceFile(machineId: string, request: WorkspaceReadFileRequest): Promise<RpcReadFileResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceReadFile, request) as RpcReadFileResponse
    }

    async listWorkspaceDirectory(machineId: string, request: WorkspaceListDirectoryRequest): Promise<RpcListDirectoryResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceListDirectory, request) as RpcListDirectoryResponse
    }

    async statWorkspaceFiles(machineId: string, request: WorkspaceStatFilesRequest): Promise<RpcStatFilesResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceStatFiles, request) as RpcStatFilesResponse
    }

    async getWorkspaceGitStatus(machineId: string, request: WorkspaceGitStatusRequest): Promise<RpcCommandResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceGitStatus, request) as RpcCommandResponse
    }

    async getWorkspaceGitDiffNumstat(machineId: string, request: WorkspaceGitDiffNumstatRequest): Promise<RpcCommandResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceGitDiffNumstat, request) as RpcCommandResponse
    }

    async getWorkspaceGitDiffFile(machineId: string, request: WorkspaceGitDiffFileRequest): Promise<RpcCommandResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceGitDiffFile, request) as RpcCommandResponse
    }

    async runRipgrep(sessionId: string, args: string[], cwd?: string, fileSearch?: FileSearchOptions): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.Ripgrep, { args, cwd, fileSearch }) as RpcCommandResponse
    }

    async runWorkspaceRipgrep(machineId: string, request: WorkspaceRipgrepRequest): Promise<RpcCommandResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceRipgrep, request) as RpcCommandResponse
    }

    async listSlashCommands(sessionId: string, agent: string): Promise<SlashCommandsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListSlashCommands, { agent }) as SlashCommandsResponse
    }

    async listSkills(sessionId: string, flavor?: string): Promise<{
        success: boolean
        skills?: Array<{ name: string; description?: string }>
        error?: string
    }> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListSkills, { flavor }) as {
            success: boolean
            skills?: Array<{ name: string; description?: string }>
            error?: string
        }
    }

    async listCodexModelsForMachine(machineId: string): Promise<RpcListCodexModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListCodexModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListCodexModelsResponse
    }

    async listOpencodeModelVariantsForMachine(machineId: string, cwd?: string | null): Promise<RpcListOpencodeModelVariantsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListOpencodeModelVariants, { cwd: cwd ?? null }, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListOpencodeModelVariantsResponse
    }

    async listCodexModelsForSession(sessionId: string): Promise<RpcListCodexModelsResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ListCodexModels,
            {},
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListCodexModelsResponse
    }

    async listCodexSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListCodexSessionsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListCodexSessions, { cwd: cwd ?? null, sessionIds }, MODEL_LIST_RPC_TIMEOUT_MS)
        return ListCodexSessionsRpcResponseSchema.parse(result)
    }

    async listPiSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListPiSessionsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListPiSessions, { cwd: cwd ?? null, sessionIds }, MODEL_LIST_RPC_TIMEOUT_MS)
        return ListPiSessionsRpcResponseSchema.parse(result)
    }

    async listOpencodeSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListOpencodeSessionsResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ListOpencodeSessions, { cwd: cwd ?? null, sessionIds }, MODEL_LIST_RPC_TIMEOUT_MS)
        return ListOpencodeSessionsRpcResponseSchema.parse(result)
    }

    async archiveCodexSessionForMachine(machineId: string, sessionId: string): Promise<RpcArchiveCodexSessionResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ArchiveCodexSession, { sessionId }, MODEL_LIST_RPC_TIMEOUT_MS)
        return ArchiveCodexSessionRpcResponseSchema.parse(result)
    }

    async listLocalSessionsForMachine(machineId: string, params: {
        flavor: LocalSessionFlavor
        cwd?: string | null
        sessionIds?: string[] | null
    }): Promise<ListLocalSessionsRpcResponse> {
        const result = await this.machineRpc(
            machineId,
            RPC_METHODS.ListLocalSessions,
            { flavor: params.flavor, cwd: params.cwd ?? null, sessionIds: params.sessionIds ?? undefined },
            MODEL_LIST_RPC_TIMEOUT_MS
        )
        return ListLocalSessionsRpcResponseSchema.parse(result)
    }

    async prepareCursorImportForMachine(
        machineId: string,
        uuid: string,
        workspacePath?: string | null
    ): Promise<PrepareCursorImportRpcResponse> {
        // ACP verify can take tens of seconds; reuse the long list timeout.
        const result = await this.machineRpc(
            machineId,
            RPC_METHODS.PrepareCursorImport,
            { uuid, workspacePath: workspacePath ?? null },
            MODEL_LIST_RPC_TIMEOUT_MS
        )
        return PrepareCursorImportRpcResponseSchema.parse(result)
    }

    async listCursorModelsForSession(sessionId: string): Promise<RpcListCursorModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListCursorModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListCursorModelsResponse
    }

    async listCursorModelsForMachine(machineId: string): Promise<RpcListCursorModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListCursorModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListCursorModelsResponse
    }

    async listOpencodeModelsForSession(sessionId: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListOpencodeModels, {}, LIST_RPC_TIMEOUT_MS) as RpcListOpencodeModelsResponse
    }

    async listOpencodeModelsForCwd(machineId: string, cwd: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListOpencodeModelsForCwd, { cwd }, LIST_RPC_TIMEOUT_MS) as RpcListOpencodeModelsResponse
    }

    async listGrokModelsForCwd(machineId: string, cwd: string): Promise<RpcListGrokModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListGrokModelsForCwd, { cwd }, LIST_RPC_TIMEOUT_MS) as RpcListGrokModelsResponse
    }

    async listGrokModelsForSession(sessionId: string): Promise<RpcListGrokModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListGrokModels, {}, LIST_RPC_TIMEOUT_MS) as RpcListGrokModelsResponse
    }

    async listDshModelsForMachine(machineId: string): Promise<RpcListDshModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListDshModelsForMachine, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListDshModelsResponse
    }

    async listDshModelsForSession(sessionId: string): Promise<RpcListDshModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListDshModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListDshModelsResponse
    }

    async listGrokReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListGrokReasoningEffortOptionsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListGrokReasoningEffortOptions, {}) as RpcListGrokReasoningEffortOptionsResponse
    }

    async listCopilotModelsForCwd(machineId: string, cwd: string): Promise<RpcListCopilotModelsResponse> {
        return await this.machineRpc(
            machineId,
            RPC_METHODS.ListCopilotModelsForCwd,
            { cwd },
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListCopilotModelsResponse
    }

    async listCopilotReasoningEffortOptionsForSession(sessionId: string): Promise<CopilotReasoningEffortResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListCopilotReasoningEffortOptions, {}) as CopilotReasoningEffortResponse
    }

    async listCopilotModelsForSession(sessionId: string): Promise<RpcListCopilotModelsResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ListCopilotModels,
            {},
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListCopilotModelsResponse
    }

    async listKimiModelsForCwd(machineId: string, cwd: string): Promise<RpcListKimiModelsResponse> {
        return await this.machineRpc(
            machineId,
            RPC_METHODS.ListKimiModelsForCwd,
            { cwd },
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListKimiModelsResponse
    }

    /**
     * Active-session Kimi discovery. The probe runs in the CLI that owns the
     * session, so it works without a background runner on the machine.
     */
    async listKimiReasoningEffortOptionsForSession(sessionId: string): Promise<KimiReasoningEffortResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListKimiReasoningEffortOptions, {}) as KimiReasoningEffortResponse
    }

    async listKimiModelsForSession(sessionId: string): Promise<RpcListKimiModelsResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ListKimiModels,
            {},
            MODEL_LIST_RPC_TIMEOUT_MS
        ) as RpcListKimiModelsResponse
    }

    /** Generic Pi RPC call — routes all Pi-specific session RPCs through
     *  a single entry point instead of per-method wrappers. */
    async callPiRpc<T = unknown>(sessionId: string, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
        return await this.sessionRpc(sessionId, method, params ?? {}, timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS) as T
    }

    /**
     * Ask the CLI to deliver one queued message into the active Pi turn
     * (Pi native steer). Only the pi flavor registers this handler.
     */
    async steerQueuedMessage(
        sessionId: string,
        localId: string,
        options?: { automatic?: boolean }
    ): Promise<{ steered: boolean; error?: string }> {
        return await this.sessionRpc(sessionId, RPC_METHODS.SteerQueuedMessage, { localId, ...options }) as {
            steered: boolean
            error?: string
        }
    }

    async forkConversation(
        sessionId: string,
        params: { messageLocalId?: string; latestCompleted?: boolean; lastTurnId?: string }
    ): Promise<import('@hapi/protocol/apiTypes').ForkConversationRpcResponse> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.ForkConversation,
            params,
            120_000
        ) as import('@hapi/protocol/apiTypes').ForkConversationRpcResponse
    }

    /** Ask a preview-capable shared runtime where its fork boundary sits. */
    async previewForkBoundary(
        sessionId: string,
        params: import('@hapi/protocol/apiTypes').PreviewForkBoundaryRequest
    ): Promise<import('@hapi/protocol/apiTypes').PreviewForkBoundaryResult> {
        // A CLI handler failure arrives as a RESOLVED {error} envelope
        // (RpcHandlerManager serializes thrown errors), not a rejected RPC:
        // unwrapped, the cast would answer the preview with a cut of
        // undefineds instead of the runtime failure.
        const result = await this.sessionRpc(
            sessionId,
            RPC_METHODS.PreviewForkBoundary,
            params,
            30_000
        ) as import('@hapi/protocol/apiTypes').PreviewForkBoundaryResult & { error?: unknown }
        if (typeof result?.error === 'string' && result.error) throw new Error(result.error)
        return result
    }

    async forkArchivedCodex(machineId: string, request: import('@hapi/protocol/apiTypes').ForkArchivedCodexRequest): Promise<import('@hapi/protocol/apiTypes').ForkArchivedCodexResponse> {
        const result = await this.machineRpc(machineId, RPC_METHODS.ForkArchivedCodex, request, 120_000) as Record<string, unknown>
        if (typeof result?.error === 'string') return { error: result.error, rollbackSafe: result.rollbackSafe === true }
        if (typeof result?.nativeSessionId !== 'string' || !result.nativeSessionId) throw new Error('Native archived fork did not return a session id')
        return { nativeSessionId: result.nativeSessionId }
    }

    async clearConversation(sessionId: string): Promise<{ sessionId: string }> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ClearConversation, {}, 120_000) as { sessionId: string }
    }

    async implementCodexPlan(sessionId: string, planId: string): Promise<ImplementCodexPlanResult> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ImplementCodexPlan, { planId }, 60_000) as ImplementCodexPlanResult
    }

    async rewindConversation(
        sessionId: string,
        params: { messageLocalId: string; discardedThroughSeq?: number; opencodeRewind?: import('@hapi/protocol/schemas').OpenCodeRewindOperation }
    ): Promise<import('@hapi/protocol/apiTypes').RewindConversationRpcResult> {
        return await this.sessionRpc(
            sessionId,
            RPC_METHODS.RewindConversation,
            params,
            120_000
        ) as import('@hapi/protocol/apiTypes').RewindConversationRpcResult
    }

    async listOpencodeReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListOpencodeReasoningEffortOptionsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListOpencodeReasoningEffortOptions, {}) as RpcListOpencodeReasoningEffortOptionsResponse
    }

    async listAgyModelsForMachine(machineId: string, options?: { refresh?: boolean }): Promise<RpcListAgyModelsResponse> {
        const params = { refresh: options?.refresh === true }
        return await this.machineRpc(machineId, RPC_METHODS.ListAgyModels, params, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListAgyModelsResponse
    }

    async listPiModelsForMachine(machineId: string): Promise<RpcListPiModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListPiModelsForMachine, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListPiModelsResponse
    }

    async listPiModelsForSession(sessionId: string): Promise<RpcListPiModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListPiModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListPiModelsResponse
    }

    async listClaudeModelsForMachine(machineId: string): Promise<RpcListClaudeModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListClaudeModels, {}, MODEL_LIST_RPC_TIMEOUT_MS) as RpcListClaudeModelsResponse
    }

    private async sessionRpc(
        sessionId: string,
        method: string,
        params: unknown,
        timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
        signal?: AbortSignal
    ): Promise<unknown> {
        return await this.rpcCall(`${sessionId}:${method}`, params, timeoutMs, signal)
    }

    private async machineRpc(
        machineId: string,
        method: string,
        params: unknown,
        timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
        signal?: AbortSignal
    ): Promise<unknown> {
        return await this.rpcCall(`${machineId}:${method}`, params, timeoutMs, signal)
    }

    private async rpcCall(
        method: string,
        params: unknown,
        timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
        signal?: AbortSignal
    ): Promise<unknown> {
        if (signal?.aborted) {
            throw new RpcCancelledError(method)
        }

        const socketId = this.rpcRegistry.getSocketIdForMethod(method)
        if (!socketId) {
            throw new RpcTargetMissingError(method, 'handler-not-registered')
        }

        const socket = this.io.of('/cli').sockets.get(socketId)
        if (!socket) {
            throw new RpcTargetMissingError(method, 'socket-disconnected')
        }

        const callId = signal ? randomUUID() : undefined
        const payload = callId
            ? { method, params: JSON.stringify(params), callId }
            : { method, params: JSON.stringify(params) }

        let response: unknown
        let onAbort: (() => void) | null = null
        try {
            const rpcPromise = socket.timeout(timeoutMs).emitWithAck('rpc-request', payload) as Promise<unknown>
            if (signal && callId) {
                // Prevent unhandled rejection if the underlying emitWithAck rejects after abort.
                rpcPromise.catch(() => undefined)
                response = await new Promise<unknown>((resolve, reject) => {
                    onAbort = () => {
                        if (typeof socket.emit === 'function') {
                            try { socket.emit('rpc-cancel', { callId }) } catch { /* socket closing */ }
                        }
                        reject(new RpcCancelledError(method))
                    }
                    if (signal.aborted) {
                        onAbort()
                        return
                    }
                    signal.addEventListener('abort', onAbort, { once: true })
                    rpcPromise.then(resolve, reject)
                })
            } else {
                response = await rpcPromise
            }
        } catch (error) {
            if (error instanceof RpcCancelledError) {
                throw error
            }
            // socket.io rejects the emitWithAck promise with a plain
            // `Error('operation has timed out')` when the ack deadline passes
            // (it exports no typed error for this). Narrow on the message and
            // rethrow as RpcTimeoutError so HTTP layers can distinguish
            // "waited out the deadline" from any other transport failure.
            if (error instanceof Error && error.message.includes('operation has timed out')) {
                void this.probeSocketForStall(socketId)
                throw new RpcTimeoutError(method, timeoutMs)
            }
            throw error
        } finally {
            if (signal && onAbort) {
                signal.removeEventListener('abort', onAbort)
            }
        }

        if (typeof response !== 'string') {
            return response
        }

        try {
            return JSON.parse(response) as unknown
        } catch {
            return response
        }
    }

    /**
     * A runner or session process can starve its RPC handlers while its
     * socket.io transport stays healthy — engine.io ping/pong keeps flowing
     * and heartbeats keep advancing, yet every app-level emitWithAck runs out
     * its full timeout.
     *
     * After an ack timeout, send one pure-memory zero-I/O `:ping` probe
     * (registered unconditionally by both Machine and Session RpcHandlerManager,
     * falling back to `:agent-availability` only for legacy runners without `:ping`).
     * If even that times out while the socket still reads connected, the app layer
     * is wedged: force a transport reconnect so the CLI rebuilds the channel
     * instead of leaving every subsequent RPC to time out cold.
     */
    private async probeSocketForStall(socketId: string): Promise<void> {
        const options = this.stallWatchdog
        if (options.enabled === false) return
        const now = options.now ?? Date.now
        const cooldownMs = options.probeCooldownMs ?? 30_000
        const last = this.probeLastRanAt.get(socketId)
        if (last !== undefined && now() - last < cooldownMs) return
        if (this.probesInFlight.has(socketId)) return
        this.probeLastRanAt.set(socketId, now())
        this.probesInFlight.add(socketId)
        try {
            const socket = this.io.of('/cli').sockets.get(socketId)
            if (!socket) {
                this.probeLastRanAt.delete(socketId)
                return
            }
            const methods = this.rpcRegistry.getMethodsForSocket(socketId)
            const probeMethod = methods.find((registered) => registered.endsWith(`:${RPC_METHODS.Ping}`))
                ?? methods.find((registered) => registered.endsWith(`:${RPC_METHODS.AgentAvailability}`))
            if (!probeMethod) return
            const probeTimeoutMs = options.probeTimeoutMs ?? 10_000
            const started = performance.now()
            try {
                await socket.timeout(probeTimeoutMs).emitWithAck('rpc-request', {
                    method: probeMethod,
                    params: JSON.stringify({})
                })
            } catch {
                if (performance.now() - started < probeTimeoutMs) {
                    // The handler answered with an error quickly — the app
                    // layer is alive; this was not a stall.
                    return
                }
                if (socket.connected) {
                    console.warn(
                        `[RPC] Stall watchdog: '${probeMethod}' probe timed out on a connected socket; forcing CLI reconnect`,
                        { socketId }
                    )
                    socket.disconnect(true)
                }
            }
        } finally {
            this.probesInFlight.delete(socketId)
        }
    }
}
