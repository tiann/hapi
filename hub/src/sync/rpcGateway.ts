import { randomUUID } from 'node:crypto'
import { getPermissionDecisionAcknowledgement, type PermissionDecisionResponse } from '@hapi/protocol/apiTypes'
import type { AgentFlavor, CodexCollaborationMode, CopilotAgentMode, PermissionMode } from '@hapi/protocol/types'
import { isObject } from '@hapi/protocol'
import { CODEX_ASYNC_QUESTION_REQUEST_PREFIX, CODEX_QUESTION_REISSUED, DEFAULT_RPC_TIMEOUT_MS, getSessionStopPreparationMethod, PERMISSION_REQUEST_NOT_FOUND_MESSAGE, RPC_METHODS, type SessionStopPreparationLease } from '@hapi/protocol/rpcMethods'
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
    ClaudeTranscriptStatusSchema,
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
    ClaudeTranscriptStatus,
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
import { rpcKey, type RpcRegistry, type RpcScope } from '../socket/rpcRegistry'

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
    constructor(readonly requestId: string) {
        super(`Permission request is no longer active: ${requestId}`)
        this.name = 'PermissionRequestNotFoundError'
    }
}

// The runner rejects with these reasons in cli/src/codex/shared/asyncQuestions.ts;
// a duplicate submission and an empty answer are not generic rejections.
const CODEX_QUESTION_ALREADY_SUBMITTED = 'Question already submitted or unavailable'
const CODEX_QUESTION_ANSWER_REQUIRED = 'An answer is required'

export class PermissionDecisionRejectedError extends Error {
    constructor(action: 'answer' | 'dismissal', reason?: string) {
        super(reason ?? `The agent rejected the ${action}`)
        this.name = 'PermissionDecisionRejectedError'
    }
}

export class PermissionQuestionReissuedError extends Error {
    constructor() {
        super('Question was reissued')
        this.name = 'PermissionQuestionReissuedError'
    }
}

export class PermissionResponseRejectedError extends Error {}

function assertPermissionDecisionAccepted(requestId: string, response: unknown, action: 'answer' | 'dismissal'): void {
    if (!isObject(response) || typeof response.error !== 'string') return
    if (response.error === PERMISSION_REQUEST_NOT_FOUND_MESSAGE) {
        throw new PermissionRequestNotFoundError(requestId)
    }
    // HTTP success closes Codex async forms before the agent publishes completion.
    if (requestId.startsWith(CODEX_ASYNC_QUESTION_REQUEST_PREFIX)) {
        if (response.error === CODEX_QUESTION_REISSUED) {
            throw new PermissionQuestionReissuedError()
        }
        // Older runners report an already consumed question with this message.
        if (response.error === 'Request already resolved or submitted') {
            throw new PermissionRequestNotFoundError(requestId)
        }
        if (response.error === CODEX_QUESTION_ALREADY_SUBMITTED || response.error === CODEX_QUESTION_ANSWER_REQUIRED) {
            throw new PermissionDecisionRejectedError(action, response.error)
        }
        throw new PermissionDecisionRejectedError(action)
    }
    throw new PermissionResponseRejectedError(response.error)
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
export type RpcClaudeTranscriptStatus = ClaudeTranscriptStatus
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

export class RpcGateway {
    constructor(
        private readonly io: Server,
        private readonly rpcRegistry: RpcRegistry
    ) {
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        mode?: PermissionMode,
        allowTools?: string[],
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        answers?: Record<string, string[]> | Record<string, { answers: string[] }>,
        instanceId?: string
    ): Promise<PermissionDecisionResponse['acknowledgement']> {
        const response = await this.sessionRpc(sessionId, RPC_METHODS.Permission, {
            id: requestId,
            approved: true,
            mode,
            allowTools,
            decision,
            answers,
            instanceId
        })
        assertPermissionDecisionAccepted(requestId, response, 'answer')
        return requestId.startsWith(CODEX_ASYNC_QUESTION_REQUEST_PREFIX)
            ? getPermissionDecisionAcknowledgement(response, requestId, instanceId)
            : undefined
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        instanceId?: string
    ): Promise<PermissionDecisionResponse['acknowledgement']> {
        const response = await this.sessionRpc(sessionId, RPC_METHODS.Permission, {
            id: requestId,
            approved: false,
            decision,
            instanceId
        })
        assertPermissionDecisionAccepted(requestId, response, 'dismissal')
        return requestId.startsWith(CODEX_ASYNC_QUESTION_REQUEST_PREFIX)
            ? getPermissionDecisionAcknowledgement(response, requestId, instanceId)
            : undefined
    }

    async abortSession(sessionId: string): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Abort, { reason: 'User aborted via Telegram Bot' })
    }

    async switchSession(sessionId: string, to: 'remote' | 'local'): Promise<void> {
        await this.sessionRpc(sessionId, RPC_METHODS.Switch, { to })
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
        resumeSessionAt?: string,
        /**
         * Explicit override for the runner's auto-create default. Needed for
         * a resume carrying `existingSessionId` whose prior launch never
         * actually started (no native thread, no messages) - the runner
         * otherwise treats any `existingSessionId` as "the workspace must
         * already exist" (tiann/hapi#2950), which is wrong for a session
         * that never got far enough to create one.
         */
        approvedNewDirectoryCreation?: boolean
    ): Promise<
        | { type: 'success'; sessionId: string }
        | {
            type: 'error'
            message: string
            code?: 'agent_unavailable' | 'outside_workspace_roots'
            agent?: AgentFlavor
            /** Explicit false = no OS child; stub safe to delete (#1911 B3). */
            childStarted?: boolean
            /**
             * The workspace directory no longer exists. Distinct from the
             * message text itself: resume, live-fork, and archived-fork
             * retry each need their own next-action instruction (there is
             * no child to resume after a failed fork, and a rejected
             * archived-fork reservation blocks reopening/archiving the
             * source until the same fork is retried) - the caller appends
             * it, this just identifies the case.
             */
            workspaceMissing?: boolean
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
                    resumeSessionAt,
                    approvedNewDirectoryCreation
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
                    // On resume this collapses to a plain string error with no
                    // follow-up approval flow wired up, so the message must
                    // not promise an "approve" action the caller cannot take -
                    // give a recovery step performable on the machine instead.
                    // The next-action instruction (resume vs retry the fork vs
                    // archive) is caller-specific - gated on workspaceMissing,
                    // not baked in here.
                    return {
                        type: 'error',
                        message: obj.isResume === true
                            ? `The workspace for this session no longer exists: ${obj.directory}. Restore the original workspace at that exact path on the machine (e.g. the removed git worktree, with its files) - an empty directory there will satisfy this check but launch the agent with none of its original context.`
                            : `Directory creation requires approval: ${obj.directory}`,
                        childStarted: false,
                        ...(obj.isResume === true ? { workspaceMissing: true } : {}),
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
            // rpcCall throws this only before emitWithAck. A reconnect can put
            // the machine online before its spawn handler is registered.
            if (error instanceof RpcTargetMissingError) {
                return { type: 'error', message: error.message, childStarted: false }
            }
            // A lost acknowledgement after dispatch is still ambiguous.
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

    async getClaudeTranscriptStatus(
        machineId: string,
        workspacePath: string,
        claudeSessionId: string,
        homeDir?: string
    ): Promise<RpcClaudeTranscriptStatus> {
        const result = await this.machineRpc(
            machineId,
            RPC_METHODS.ClaudeTranscriptStatus,
            { workspacePath, claudeSessionId, homeDir }
        )
        return ClaudeTranscriptStatusSchema.parse(result)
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

    async readGeneratedImage(sessionId: string, imageId: string): Promise<RpcGeneratedImageResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ReadGeneratedImage, { id: imageId }) as RpcGeneratedImageResponse
    }

    async listDirectory(sessionId: string, path: string): Promise<RpcListDirectoryResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListDirectory, { path }) as RpcListDirectoryResponse
    }

    async statFiles(sessionId: string, paths: string[], signal?: AbortSignal): Promise<RpcStatFilesResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.StatFiles, { paths }, DEFAULT_RPC_TIMEOUT_MS, signal) as RpcStatFilesResponse
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<RpcUploadFileResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.UploadFile, { sessionId, filename, content, mimeType }) as RpcUploadFileResponse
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

    async statWorkspaceFiles(machineId: string, request: WorkspaceStatFilesRequest, signal?: AbortSignal): Promise<RpcStatFilesResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceStatFiles, request, DEFAULT_RPC_TIMEOUT_MS, signal) as RpcStatFilesResponse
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

    async runRipgrep(sessionId: string, args: string[], cwd?: string, fileSearch?: FileSearchOptions, signal?: AbortSignal): Promise<RpcCommandResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.Ripgrep, { args, cwd, fileSearch }, DEFAULT_RPC_TIMEOUT_MS, signal) as RpcCommandResponse
    }

    async runWorkspaceRipgrep(machineId: string, request: WorkspaceRipgrepRequest, signal?: AbortSignal): Promise<RpcCommandResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.WorkspaceRipgrep, request, DEFAULT_RPC_TIMEOUT_MS, signal) as RpcCommandResponse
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
        return await this.sessionRpc(sessionId, RPC_METHODS.ListOpencodeModels, {}) as RpcListOpencodeModelsResponse
    }

    async listOpencodeModelsForCwd(machineId: string, cwd: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListOpencodeModelsForCwd, { cwd }) as RpcListOpencodeModelsResponse
    }

    async listGrokModelsForCwd(machineId: string, cwd: string): Promise<RpcListGrokModelsResponse> {
        return await this.machineRpc(machineId, RPC_METHODS.ListGrokModelsForCwd, { cwd }) as RpcListGrokModelsResponse
    }

    async listGrokModelsForSession(sessionId: string): Promise<RpcListGrokModelsResponse> {
        return await this.sessionRpc(sessionId, RPC_METHODS.ListGrokModels, {}) as RpcListGrokModelsResponse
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
        return await this.rpcCall('session', sessionId, `${sessionId}:${method}`, params, timeoutMs, signal)
    }

    private async machineRpc(
        machineId: string,
        method: string,
        params: unknown,
        timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
        signal?: AbortSignal
    ): Promise<unknown> {
        return await this.rpcCall('machine', machineId, `${machineId}:${method}`, params, timeoutMs, signal)
    }

    private async rpcCall(scope: RpcScope, targetId: string, method: string, params: unknown, timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS, signal?: AbortSignal): Promise<unknown> {
        const socketId = this.rpcRegistry.getSocketIdForMethod(rpcKey(scope, targetId, method))
        if (!socketId) {
            throw new RpcTargetMissingError(method, 'handler-not-registered')
        }

        const socket = this.io.of('/cli').sockets.get(socketId)
        if (!socket) {
            throw new RpcTargetMissingError(method, 'socket-disconnected')
        }

        if (signal?.aborted) {
            throw createAbortError()
        }

        const requestId = signal ? randomUUID() : undefined
        const responsePromise = socket.timeout(timeoutMs).emitWithAck('rpc-request', {
            method,
            params: JSON.stringify(params),
            ...(requestId ? { requestId } : {})
        }) as Promise<unknown>

        const response = requestId && signal
            ? await new Promise<unknown>((resolve, reject) => {
                let settled = false
                const cleanup = () => signal.removeEventListener('abort', onAbort)
                const onAbort = () => {
                    if (settled) return
                    settled = true
                    socket.emit('rpc-cancel', { requestId })
                    cleanup()
                    reject(createAbortError())
                }

                signal.addEventListener('abort', onAbort, { once: true })
                responsePromise.then((value) => {
                    if (settled) return
                    settled = true
                    cleanup()
                    resolve(value)
                }, (error: unknown) => {
                    if (settled) return
                    settled = true
                    cleanup()
                    reject(error)
                })

                if (signal.aborted) onAbort()
            })
            : await responsePromise

        if (typeof response !== 'string') {
            return response
        }

        try {
            return JSON.parse(response) as unknown
        } catch {
            return response
        }
    }
}

function createAbortError(): Error {
    const error = new Error('Request aborted')
    error.name = 'AbortError'
    return error
}
