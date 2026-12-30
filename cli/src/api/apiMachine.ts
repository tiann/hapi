/**
 * WebSocket client for machine/runner communication with hapi-hub
 */

import { io, type Socket } from 'socket.io-client'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { logger } from '@/ui/logger'
import { ForkArchivedCodexRequestSchema } from '@hapi/protocol/apiTypes'
import { configuration } from '@/configuration'
import type { ClientToServerEvents, ServerToClientEvents, Update, UpdateMachineBody } from '@hapi/protocol'
import {
    ArchiveCodexSessionRpcRequestSchema,
    ListCodexSessionsRpcRequestSchema,
    ListOpencodeSessionsRpcRequestSchema,
    ListPiSessionsRpcRequestSchema,
    PrepareCursorImportRpcRequestSchema,
    type ArchiveCodexSessionRpcResponse,
    type AgentAvailabilityResponse,
    type AgentQuotasRequest,
    type AgentQuotasResponse,
    type ListCodexSessionsRpcResponse,
    type ListOpencodeSessionsRpcResponse,
    type ListPiSessionsRpcResponse,
    type MachineDirectoryEntry,
    type MachineListDirectoryResponse,
    type PathExistsResponse,
    type PrepareCursorImportRpcResponse
} from '@hapi/protocol/apiTypes'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { RUNNER_CAPABILITIES } from '@hapi/protocol'
import type { RunnerState, Machine, MachineMetadata } from './types'
import { RunnerStateSchema, MachineMetadataSchema } from './types'
import { getInstalledCliMtimeMs } from '@/runner/controlClient'
import type { ChildExitNotice } from '@/runner/childExitNotice'
import { backoff } from '@/utils/time'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { RpcHandlerManager } from './rpc/RpcHandlerManager'
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers'
import { registerWorkspaceFileHandlers } from '../modules/common/workspaceFileHandlers'
import { setAgyCatalogChangeListener } from '../modules/common/agyModels'
import {
    listOpencodeModelsForCwd,
    type ListOpencodeModelsForCwdRequest,
    type ListOpencodeModelsForCwdResponse
} from '../modules/common/opencodeModels'
import {
    listOpencodeModelVariants,
    type ListOpencodeModelVariantsResponse
} from '../modules/common/opencodeModelVariants'
import {
    listGrokModelsForCwd,
    type ListGrokModelsForCwdRequest,
    type ListGrokModelsForCwdResponse
} from '../modules/common/grokModels'
import {
    listDshModelsForMachine,
    type ListDshModelsForMachineResponse
} from '../modules/common/dshModels'
import {
    listCopilotModelsForCwd,
    type ListCopilotModelsForCwdRequest,
    type ListCopilotModelsForCwdResponse
} from '../modules/common/copilotModels'
import {
    listKimiModelsForCwd,
    type ListKimiModelsForCwdRequest,
    type ListKimiModelsForCwdResponse
} from '../modules/common/kimiModels'
import type { SpawnSessionOptions, SpawnSessionResult } from '../modules/common/rpcTypes'
import { applyVersionedAck } from './versionedUpdate'
import {
    archiveLocalCodexSession,
    listLocalCodexSessionSummaries,
    listLocalCodexSessionsWithMessagesByIds
} from '../modules/common/codexSessions'
import { listLocalPiSessionSummaries, listLocalPiSessionsWithMessagesByIds } from '../modules/common/piSessions'
import { listLocalOpencodeSessionSummaries, listLocalOpencodeSessionsWithMessagesByIds } from '../modules/common/opencodeSessions'
import { registerLocalSessionHandlers } from '../modules/common/localSessions/rpcHandlers'
import { registerLocalSessionSource } from '../modules/common/localSessions/registry'
import { codexLocalSessionSource } from '../modules/common/localSessions/sources/codex'
import { piLocalSessionSource } from '../modules/common/localSessions/sources/pi'
import { opencodeLocalSessionSource } from '../modules/common/localSessions/sources/opencode'
import { claudeLocalSessionSource } from '../modules/common/localSessions/sources/claude'
import { cursorLocalSessionSource } from '../modules/common/localSessions/sources/cursor'
import { buildSocketIoExtraHeaderOptions } from './hubExtraHeaders'
import { collectMachineHealth } from '@/utils/machineHealth'
import { inspectCursorChatStore } from '@/cursor/cursorChatStoreStatus'
import { inspectClaudeTranscript } from '@/claude/utils/claudeCheckSession'
import { homedir } from 'node:os'
import type { ClaudeTranscriptStatus, CursorChatStoreStatus } from '@hapi/protocol/apiTypes'
import { MachinePathPolicy } from './machinePathPolicy'
import { getAgentAvailabilityResponse } from '@/agent/agentAvailability'
import {
    QueryUsageRequestSchema,
    SaveUsageQuerySettingsRequestSchema,
    TestUsageQueryRequestSchema,
    UsageQueryAgentRequestSchema
} from '@hapi/protocol/usageQuery'
import { UsageQueryService } from '@/usageQuery/service'
import { getAgentQuotasResponse } from '@/agent/agentQuotas'

export { normalizeWindowsDriveRoot } from './machinePathPolicy'

type MachineRpcHandlers = {
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>
    stopSession: (
        sessionId: string,
        opts?: { processStartMarker?: string }
    ) => Promise<'stopped' | 'already_gone' | 'still_alive' | 'unknown'>
    requestShutdown: () => void
}

interface PathExistsRequest {
    paths: string[]
}

interface ListMachineDirectoryRequest {
    path: string
    includeHidden?: boolean
}

interface CursorChatStoreStatusRequest {
    workspacePath: string
    cursorSessionId: string
    homeDir?: string
}

interface ClaudeTranscriptStatusRequest {
    workspacePath: string
    claudeSessionId: string
    homeDir?: string
}

function workspaceRootsEqual(left?: string[], right?: string[]): boolean {
    const normalizedLeft = left ?? []
    const normalizedRight = right ?? []
    if (normalizedLeft.length !== normalizedRight.length) {
        return false
    }

    return normalizedLeft.every((value, index) => value === normalizedRight[index])
}

function formatWorkspaceRoots(paths?: string[]): string {
    return paths?.length ? paths.join(', ') : '(none)'
}

/** Default number of consecutive connect failures before rotating to the next hub entry. */
export const DEFAULT_FAILOVER_AFTER = 5

/** How long to dwell on a fallback hub entry before retrying the primary entry. */
export const PRIMARY_ENTRY_RETRY_DELAY_MS = 30 * 60 * 1000

/**
 * Builds the hub entry rotation ring: the primary entry (HAPI_API_URL) first,
 * then the comma-separated HAPI_API_FALLBACK_URLS entries. Trailing slashes are
 * stripped from fallback entries so they compose cleanly into the `<origin>/cli`
 * socket URL; the primary entry is kept verbatim. Duplicates (against the
 * primary or within the list) are dropped. When the env is unset or every entry
 * is blank the ring holds only the primary, which disables rotation entirely
 * (single-URL behavior, zero regression).
 */
export function buildHubEntryRotation(primaryUrl: string, fallbackUrlsEnv: string | undefined): string[] {
    const primary = primaryUrl.trim()
    const fallbacks: string[] = []
    for (const rawEntry of (fallbackUrlsEnv ?? '').split(',')) {
        const entry = rawEntry.trim().replace(/\/+$/, '')
        if (!entry || entry === primary || fallbacks.includes(entry)) continue
        fallbacks.push(entry)
    }
    return [primary, ...fallbacks]
}

/**
 * Parses HAPI_API_FAILOVER_AFTER (minimum 1). Unset, non-numeric or
 * non-positive values fall back to the default.
 */
export function resolveFailoverThreshold(envValue: string | undefined): number {
    const parsed = Number.parseInt((envValue ?? '').trim(), 10)
    if (!Number.isFinite(parsed) || parsed < 1) {
        return DEFAULT_FAILOVER_AFTER
    }
    return parsed
}

export class ApiMachineClient {
    private socket!: Socket<ServerToClientEvents, ClientToServerEvents>
    private keepAliveInterval: NodeJS.Timeout | null = null
    private keepAliveStartTimeout: ReturnType<typeof setTimeout> | null = null
    // Hub entry rotation ring: primary (HAPI_API_URL) first, fallbacks from
    // HAPI_API_FALLBACK_URLS after. A single-entry ring disables rotation and
    // keeps the client identical to the old single-URL implementation.
    private hubEntries: string[] = [configuration.apiUrl]
    private activeEntryIndex = 0
    private connectFailureStreak = 0
    private failoverAfter = DEFAULT_FAILOVER_AFTER
    private primaryEntryRetryTimer: ReturnType<typeof setTimeout> | null = null
    private readonly unconfirmedExits = new Map<ChildExitNotice, () => void>()
    private rpcHandlerManager: RpcHandlerManager
    private readonly usageQueryService: UsageQueryService

    private readonly pathPolicy: MachinePathPolicy

    constructor(
        private readonly token: string,
        private readonly machine: Machine,
        private readonly workspaceRoots?: string[]
    ) {
        this.pathPolicy = new MachinePathPolicy({
            workspaceRoots,
        })

        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.machine.id,
            logger: (msg, data) => logger.debug(msg, data)
        })
        this.usageQueryService = new UsageQueryService({
            settingsFile: join(configuration.happyHomeDir, 'usage-query.json')
        })

        registerCommonHandlers(this.rpcHandlerManager, getInvokedCwd())
        registerWorkspaceFileHandlers(this.rpcHandlerManager, {
            resolveForCheck: (path) => this.pathPolicy.resolveForCheck(path),
            isWithinSpawnRoots: (path) => this.pathPolicy.isWithinSpawnRoots(path),
        })

        // Only the machine daemon answers `<machineId>:listAgyModels`, so it is
        // the one process that can tell the hub its catalog moved.
        setAgyCatalogChangeListener(() => {
            this.socket.emit('machine-agy-models-changed', { machineId: this.machine.id })
        })

        this.rpcHandlerManager.registerHandler<unknown, AgentAvailabilityResponse>(
            RPC_METHODS.AgentAvailability,
            async () => getAgentAvailabilityResponse()
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQueryGetSettings,
            async (params) => {
                const parsed = UsageQueryAgentRequestSchema.parse(params)
                return await this.usageQueryService.getSettings(parsed.agent)
            }
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQuerySaveSettings,
            async (params) => {
                const parsed = SaveUsageQuerySettingsRequestSchema.parse(params)
                return await this.usageQueryService.saveSettings(parsed.agent, parsed)
            }
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQueryTest,
            async (params) => {
                const parsed = TestUsageQueryRequestSchema.parse(params)
                return await this.usageQueryService.test(parsed.agent, parsed.template)
            }
        )

        this.rpcHandlerManager.registerHandler(
            RPC_METHODS.UsageQuery,
            async (params) => {
                const parsed = QueryUsageRequestSchema.parse(params)
                return await this.usageQueryService.query(parsed.agent, parsed.force === true)
            }
        )

        this.rpcHandlerManager.registerHandler<AgentQuotasRequest, AgentQuotasResponse>(
            RPC_METHODS.AgentQuotas,
            async (params) => await getAgentQuotasResponse({ refresh: params?.refresh === true })
        )

        this.rpcHandlerManager.registerHandler<PathExistsRequest, PathExistsResponse>(RPC_METHODS.PathExists, async (params) => {
            const rawPaths = Array.isArray(params?.paths) ? params.paths : []
            const uniquePaths = Array.from(new Set(rawPaths.filter((path): path is string => typeof path === 'string')))
            const exists: Record<string, boolean> = {}
            const outsideWorkspaceRoots: string[] = []

            await Promise.all(uniquePaths.map(async (path) => {
                const trimmed = path.trim()
                if (!trimmed) return
                const resolved = await this.pathPolicy.resolveForCheck(trimmed)
                if (!this.pathPolicy.isWithinSpawnRoots(resolved)) {
                    exists[trimmed] = false
                    outsideWorkspaceRoots.push(trimmed)
                    return
                }
                try {
                    const stats = await stat(resolved)
                    exists[trimmed] = stats.isDirectory()
                } catch {
                    exists[trimmed] = false
                }
            }))

            return {
                exists,
                ...(outsideWorkspaceRoots.length > 0 ? { outsideWorkspaceRoots } : {}),
            }
        })

        this.rpcHandlerManager.registerHandler<CursorChatStoreStatusRequest, CursorChatStoreStatus>(
            RPC_METHODS.CursorChatStoreStatus,
            async (params) => {
                const recordedHome = typeof params?.homeDir === 'string' ? params.homeDir.trim() : ''
                return await inspectCursorChatStore({
                    home: recordedHome || homedir(),
                    workspacePath: typeof params?.workspacePath === 'string' ? params.workspacePath : '',
                    cursorSessionId: typeof params?.cursorSessionId === 'string' ? params.cursorSessionId : ''
                })
            }
        )

        this.rpcHandlerManager.registerHandler<ClaudeTranscriptStatusRequest, ClaudeTranscriptStatus>(
            RPC_METHODS.ClaudeTranscriptStatus,
            async (params) => {
                const recordedHome = typeof params?.homeDir === 'string' ? params.homeDir.trim() : ''
                return inspectClaudeTranscript({
                    home: recordedHome || undefined,
                    workspacePath: typeof params?.workspacePath === 'string' ? params.workspacePath : '',
                    sessionId: typeof params?.claudeSessionId === 'string' ? params.claudeSessionId : ''
                })
            }
        )

        this.rpcHandlerManager.registerHandler<ListMachineDirectoryRequest, MachineListDirectoryResponse>(RPC_METHODS.ListMachineDirectory, async (params) => {
            const rawPath = typeof params?.path === 'string' ? params.path.trim() : ''
            if (!rawPath) {
                return { success: false, error: 'Path is required' }
            }

            const includeHidden = params?.includeHidden === true

            const targetPath = await this.pathPolicy.resolveForCheck(rawPath)
            if (!this.pathPolicy.isWithinBrowseRoots(targetPath)) {
                return { success: false, error: 'Path is outside workspace roots' }
            }

            try {
                const dirStat = await stat(targetPath)
                if (!dirStat.isDirectory()) {
                    return { success: false, error: 'Path is not a directory' }
                }

                const dirEntries = await readdir(targetPath, { withFileTypes: true })
                const entries: MachineDirectoryEntry[] = []

                await Promise.all(dirEntries.map(async (entry) => {
                    if (!includeHidden && entry.name.startsWith('.')) return

                    const fullPath = join(targetPath, entry.name)
                    const resolvedEntryPath = entry.isSymbolicLink()
                        ? await this.pathPolicy.resolveForCheck(fullPath)
                        : fullPath
                    if (!this.pathPolicy.isWithinBrowseRoots(resolvedEntryPath)) return
                    const stats = await stat(resolvedEntryPath).catch(() => undefined)
                    let type: 'file' | 'directory' | 'other' = 'other'
                    let isGitRepo = false

                    if (entry.isDirectory() || stats?.isDirectory()) {
                        type = 'directory'
                        try {
                            const gitStat = await stat(join(resolvedEntryPath, '.git'))
                            isGitRepo = gitStat.isDirectory() || gitStat.isFile()
                        } catch {
                            // not a git repo
                        }
                    } else if (entry.isFile() || stats?.isFile()) {
                        type = 'file'
                    }

                    entries.push({ name: entry.name, type, size: stats?.size, modified: stats?.mtime.getTime(), isGitRepo })
                }))

                entries.sort((a, b) => {
                    if (a.type === 'directory' && b.type !== 'directory') return -1
                    if (a.type !== 'directory' && b.type === 'directory') return 1
                    return a.name.localeCompare(b.name)
                })

                return { success: true, entries }
            } catch (error) {
                return { success: false, error: error instanceof Error ? error.message : 'Failed to list directory' }
            }
        })

        // OpenCode model discovery spawns an `opencode acp` subprocess scoped to the
        // requested cwd, so it must obey the same workspace-root containment as
        // `list-directory` and `spawn-happy-session`. Re-register the handler that
        // `registerCommonHandlers` installed unguarded with a guarded version that
        // resolves symlinks and rejects paths outside the configured root before
        // delegating to the lower-level probe. This intentionally overwrites the
        // earlier registration on the same scoped method name.
        this.rpcHandlerManager.registerHandler<ListOpencodeModelsForCwdRequest, ListOpencodeModelsForCwdResponse>(
            RPC_METHODS.ListOpencodeModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) {
                    return { success: false, error: 'cwd is required' }
                }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listOpencodeModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<{ cwd?: string | null }, ListOpencodeModelVariantsResponse>(
            RPC_METHODS.ListOpencodeModelVariants,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) {
                    return { success: false, error: 'cwd is required' }
                }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listOpencodeModelVariants({ cwd: resolvedCwd })
            }
        )

        this.rpcHandlerManager.registerHandler<ListGrokModelsForCwdRequest, ListGrokModelsForCwdResponse>(
            RPC_METHODS.ListGrokModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listGrokModelsForCwd(resolvedCwd)
            }
        )

        // DSH models are machine-global, so unlike the cwd-scoped probes above
        // this handler takes no parameters.
        this.rpcHandlerManager.registerHandler<undefined, ListDshModelsForMachineResponse>(
            RPC_METHODS.ListDshModelsForMachine,
            async () => {
                return await listDshModelsForMachine()
            }
        )

        this.rpcHandlerManager.registerHandler<ListCopilotModelsForCwdRequest, ListCopilotModelsForCwdResponse>(
            RPC_METHODS.ListCopilotModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listCopilotModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<ListKimiModelsForCwdRequest, ListKimiModelsForCwdResponse>(
            RPC_METHODS.ListKimiModelsForCwd,
            async (params) => {
                const rawCwd = typeof params?.cwd === 'string' ? params.cwd.trim() : ''
                if (!rawCwd) return { success: false, error: 'cwd is required' }

                const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                    return { success: false, error: 'Path is outside workspace roots' }
                }

                return await listKimiModelsForCwd(resolvedCwd)
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListCodexSessionsRpcResponse>(
            RPC_METHODS.ListCodexSessions,
            async (params) => {
                const parsed = ListCodexSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Codex sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                const requestedIds = parsed.data.sessionIds
                    ? new Set(parsed.data.sessionIds)
                    : null
                const allSessions = requestedIds
                    ? listLocalCodexSessionsWithMessagesByIds(requestedIds)
                    : listLocalCodexSessionSummaries()
                const sessions = []
                for (const session of allSessions) {
                    if (await this.isLocalSessionWithinWorkspaceRoots(session)) {
                        sessions.push(session)
                    }
                }
                return { success: true, sessions }
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ArchiveCodexSessionRpcResponse>(
            RPC_METHODS.ArchiveCodexSession,
            async (params) => {
                const parsed = ArchiveCodexSessionRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Codex archive request' }
                const sessionId = parsed.data.sessionId.trim()
                return await archiveLocalCodexSession(sessionId, {
                    canArchive: (session) => this.isLocalSessionWithinWorkspaceRoots(session)
                })
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListPiSessionsRpcResponse>(
            RPC_METHODS.ListPiSessions,
            async (params) => {
                const parsed = ListPiSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Pi sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                const requestedIds = parsed.data.sessionIds ? new Set(parsed.data.sessionIds) : null
                const allSessions = requestedIds
                    ? listLocalPiSessionsWithMessagesByIds(requestedIds)
                    : listLocalPiSessionSummaries()
                const sessions = []
                for (const session of allSessions) {
                    if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                }
                return { success: true, sessions }
            }
        )

        this.rpcHandlerManager.registerHandler<unknown, ListOpencodeSessionsRpcResponse>(
            RPC_METHODS.ListOpencodeSessions,
            async (params) => {
                const parsed = ListOpencodeSessionsRpcRequestSchema.safeParse(params)
                if (!parsed.success) return { success: false, error: 'Invalid Opencode sessions request' }
                const rawCwd = typeof parsed.data.cwd === 'string' ? parsed.data.cwd.trim() : ''
                if (rawCwd) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(rawCwd)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return { success: false, error: 'Path is outside workspace roots' }
                    }
                }
                const requestedIds = parsed.data.sessionIds ? new Set(parsed.data.sessionIds) : null
                let allSessions
                try {
                    allSessions = requestedIds
                        ? await listLocalOpencodeSessionsWithMessagesByIds(requestedIds)
                        : await listLocalOpencodeSessionSummaries()
                } catch (error) {
                    return { success: false, error: error instanceof Error ? error.message : 'Failed to read local OpenCode sessions' }
                }
                const sessions = []
                for (const session of allSessions) {
                    if (await this.isLocalSessionWithinWorkspaceRoots(session)) sessions.push(session)
                }
                return { success: true, sessions }
            }
        )

        for (const source of [
            codexLocalSessionSource,
            piLocalSessionSource,
            opencodeLocalSessionSource,
            claudeLocalSessionSource,
            cursorLocalSessionSource
        ]) {
            registerLocalSessionSource(source)
        }
        registerLocalSessionHandlers({
            registerHandler: (method, handler) => this.rpcHandlerManager.registerHandler(method, handler),
            resolveForCheck: (path) => this.pathPolicy.resolveForCheck(path),
            isWithinSpawnRoots: (path) => this.pathPolicy.isWithinSpawnRoots(path),
            isSessionWithinWorkspaceRoots: (session) => this.isLocalSessionWithinWorkspaceRoots(session)
        })

        this.rpcHandlerManager.registerHandler<unknown, PrepareCursorImportRpcResponse>(
            RPC_METHODS.PrepareCursorImport,
            async (params) => {
                const parsed = PrepareCursorImportRpcRequestSchema.safeParse(params)
                if (!parsed.success) {
                    const rawUuid = typeof (params as Record<string, unknown> | null)?.uuid === 'string'
                        ? String((params as Record<string, unknown>).uuid).trim() || 'invalid'
                        : 'invalid'
                    return {
                        success: false,
                        uuid: rawUuid,
                        reason: 'internal_error',
                        message: 'Invalid Cursor import prepare request',
                        durationMs: 0
                    }
                }
                const workspacePath = typeof parsed.data.workspacePath === 'string' ? parsed.data.workspacePath.trim() : ''
                if (workspacePath) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(workspacePath)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return {
                            success: false,
                            uuid: parsed.data.uuid,
                            reason: 'internal_error',
                            message: 'Path is outside workspace roots',
                            durationMs: 0
                        }
                    }
                }
                // Dynamic import: cursorImportSessions pulls bun:sqlite off the apiMachine hot path.
                const { prepareCursorImportOnDisk } = await import('../modules/common/cursorImportSessions')
                const prepared = await prepareCursorImportOnDisk({
                    uuid: parsed.data.uuid.trim(),
                    workspacePath: parsed.data.workspacePath ?? null,
                    home: homedir()
                })
                // Prepare may resolve cwd from ACP meta when the request omitted
                // workspacePath — re-gate the final path against spawn roots.
                if (prepared.success === true) {
                    const resolvedCwd = await this.pathPolicy.resolveForCheck(prepared.workspacePath)
                    if (!this.pathPolicy.isWithinSpawnRoots(resolvedCwd)) {
                        return {
                            success: false,
                            uuid: prepared.uuid,
                            reason: 'internal_error',
                            message: 'Path is outside workspace roots',
                            durationMs: prepared.durationMs
                        }
                    }
                }
                return prepared
            }
        )
    }

    private async isLocalSessionWithinWorkspaceRoots(session: { cwd?: string | null }): Promise<boolean> {
        if (!this.pathPolicy.hasWorkspaceRoots()) return true
        const cwd = session.cwd?.trim()
        if (!cwd) return false
        const resolvedCwd = await this.pathPolicy.resolveForCheck(cwd)
        return this.pathPolicy.isWithinSpawnRoots(resolvedCwd)
    }

    setRPCHandlers({ spawnSession, stopSession, requestShutdown }: MachineRpcHandlers): void {
        this.rpcHandlerManager.registerHandler(RPC_METHODS.ForkArchivedCodex, async (raw: unknown) => {
            const request = ForkArchivedCodexRequestSchema.parse(raw)
            const { forkArchivedCodex } = await import('@/codex/shared/archivedFork')
            return forkArchivedCodex(request, () => this.pathPolicy.allowsSpawn(request.directory))
        })
        this.rpcHandlerManager.registerHandler(RPC_METHODS.SpawnHappySession, async (params: any) => {
            const { directory, sessionId, existingSessionId, reservedSessionId, resumeSessionId, machineId, approvedNewDirectoryCreation, agent, model, effort, modelReasoningEffort, yolo, permissionMode, serviceTier, collaborationMode, copilotAgentMode, token, sessionType, worktreeName, startingMode, forkSession, resumeSessionAt } = params || {}

            if (!directory) {
                throw new Error('Directory is required')
            }

            const resolvedDirectory = await this.pathPolicy.resolveForCheck(directory)
            if (!this.pathPolicy.isWithinSpawnRoots(resolvedDirectory)) {
                return {
                    type: 'error',
                    errorMessage: 'Directory is outside this machine\'s workspace roots',
                    code: 'outside_workspace_roots',
                    // Pre-exec: no OS child — hub must delete the prealloc stub (#1911).
                    childStarted: false,
                }
            }

            const result = await spawnSession({
                directory,
                sessionId,
                existingSessionId,
                reservedSessionId,
                resumeSessionId,
                machineId,
                approvedNewDirectoryCreation,
                agent,
                model,
                effort,
                modelReasoningEffort,
                yolo,
                permissionMode,
                serviceTier,
                collaborationMode,
                copilotAgentMode,
                token,
                sessionType,
                worktreeName,
                startingMode,
                forkSession: forkSession === true,
                resumeSessionAt: typeof resumeSessionAt === 'string' ? resumeSessionAt : undefined,
                validateDirectory: async (path) => await this.pathPolicy.allowsSpawn(path),
            })

            switch (result.type) {
                case 'success':
                    return { type: 'success', sessionId: result.sessionId }
                case 'requestToApproveDirectoryCreation':
                    return { type: 'requestToApproveDirectoryCreation', directory: result.directory }
                case 'error':
                    return {
                        type: 'error',
                        errorMessage: result.errorMessage,
                        code: result.code,
                        agent: result.agent,
                        // Only an explicit false lets the hub delete the
                        // preallocated stub; omitted means a child may exist.
                        ...(result.childStarted === false ? { childStarted: false } : {}),
                    }
            }
        })

        this.rpcHandlerManager.registerHandler(RPC_METHODS.StopSession, async (params: any) => {
            const { sessionId, processStartMarker } = params || {}
            if (!sessionId) {
                throw new Error('Session ID is required')
            }

            const status = await stopSession(
                sessionId,
                typeof processStartMarker === 'string' ? { processStartMarker } : undefined
            )
            return { status }
        })

        this.rpcHandlerManager.registerHandler(RPC_METHODS.StopRunner, () => {
            setTimeout(() => requestShutdown(), 100)
            return { message: 'Runner stop request acknowledged' }
        })
    }

    async updateMachineMetadata(handler: (metadata: MachineMetadata | null) => MachineMetadata): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.metadata)

            const answer = await this.socket.emitWithAck('machine-update-metadata', {
                machineId: this.machine.id,
                metadata: updated,
                expectedVersion: this.machine.metadataVersion
            }) as unknown

            applyVersionedAck(answer, {
                valueKey: 'metadata',
                parseValue: (value) => {
                    const parsed = MachineMetadataSchema.safeParse(value)
                    return parsed.success ? parsed.data : null
                },
                applyValue: (value) => {
                    this.machine.metadata = value
                },
                applyVersion: (version) => {
                    this.machine.metadataVersion = version
                },
                logInvalidValue: (context, version) => {
                    const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                    logger.debug(`[API MACHINE] Ignoring invalid metadata value from ${suffix}`, { version })
                },
                invalidResponseMessage: 'Invalid machine-update-metadata response',
                errorMessage: 'Machine metadata update failed',
                versionMismatchMessage: 'Metadata version mismatch'
            })
        })
    }

    async updateRunnerState(handler: (state: RunnerState | null) => RunnerState): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.runnerState)

            const answer = await this.socket.emitWithAck('machine-update-state', {
                machineId: this.machine.id,
                runnerState: updated,
                expectedVersion: this.machine.runnerStateVersion
            }) as unknown

            applyVersionedAck(answer, {
                valueKey: 'runnerState',
                parseValue: (value) => {
                    const parsed = RunnerStateSchema.safeParse(value)
                    return parsed.success ? parsed.data : null
                },
                applyValue: (value) => {
                    this.machine.runnerState = value
                },
                applyVersion: (version) => {
                    this.machine.runnerStateVersion = version
                },
                logInvalidValue: (context, version) => {
                    const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                    logger.debug(`[API MACHINE] Ignoring invalid runnerState value from ${suffix}`, { version })
                },
                invalidResponseMessage: 'Invalid machine-update-state response',
                errorMessage: 'Machine state update failed',
                versionMismatchMessage: 'Runner state version mismatch'
            })
        })
    }

    /**
     * Tell the hub a runner-owned child died without the CLI's normal
     * session-end handshake. Best effort: the hub also has the child socket
     * and its keep-alive expiry as a backstop if this frame is lost.
     */
    reportSessionChildExited(payload: {
        sid: string
        pid: number
        processStartMarker?: string
        time?: number
    }): void {
        if (!this.socket) return
        this.socket.emit('session-child-exited', {
            machineId: this.machine.id,
            sid: payload.sid,
            pid: payload.pid,
            ...(payload.processStartMarker ? { processStartMarker: payload.processStartMarker } : {}),
            time: payload.time ?? Date.now()
        })
    }

    /**
     * Reports a child that was killed, or that died while no runner was
     * watching. Nothing else makes the hub continue its turn, so every
     * connection sends this again until the hub confirms it. Older hubs never do.
     */
    reportExitUntilConfirmed(notice: ChildExitNotice): Promise<void> {
        return new Promise((resolve) => {
            this.unconfirmedExits.set(notice, resolve)
            if (this.socket?.connected) this.sendUnconfirmedExit(notice, resolve)
        })
    }

    private sendUnconfirmedExit(notice: ChildExitNotice, confirm: () => void): void {
        this.socket.emit('session-child-exited', {
            ...notice,
            machineId: this.machine.id,
            time: notice.time ?? Date.now()
        }, () => {
            this.unconfirmedExits.delete(notice)
            // The hub waits for the first health reading from after the kill.
            if (notice.killed) this.startKeepAlive()
            confirm()
        })
    }

    connect(): void {
        // Snapshot the rotation ring on connect: primary entry first, fallback
        // entries from env after. Unset/blank env yields a single-entry ring,
        // which keeps the client exactly on the primary URL (zero regression).
        this.hubEntries = buildHubEntryRotation(configuration.apiUrl, process.env.HAPI_API_FALLBACK_URLS)
        this.failoverAfter = resolveFailoverThreshold(process.env.HAPI_API_FAILOVER_AFTER)
        this.activeEntryIndex = 0
        this.connectFailureStreak = 0
        this.createSocket()
    }

    /**
     * Creates — and, after hub entry rotation, re-creates — the machine socket
     * against the currently active entry. Everything origin-independent
     * (auth token, transport options, extra headers) is rebuilt identically
     * for every entry because they all flow through this single path.
     */
    private createSocket(): void {
        this.socket = io(`${this.hubEntries[this.activeEntryIndex]}/cli`, {
            transports: ['websocket'],
            auth: {
                token: this.token,
                clientType: 'machine-scoped' as const,
                machineId: this.machine.id
            },
            path: '/socket.io/',
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            ...buildSocketIoExtraHeaderOptions()
        })

        this.socket.on('connect', () => {
            logger.debug('[API MACHINE] Connected to bot')
            // A completed handshake proves the active entry works: reset the
            // failure streak and, while dwelling on a fallback entry, arm the
            // periodic retry of the primary entry.
            this.connectFailureStreak = 0
            this.schedulePrimaryEntryRetry()
            this.rpcHandlerManager.onSocketConnect(this.socket)
            for (const [notice, confirm] of this.unconfirmedExits) this.sendUnconfirmedExit(notice, confirm)
            this.updateRunnerState((state) => ({
                ...(state ?? {}),
                status: 'running',
                pid: process.pid,
                httpPort: this.machine.runnerState?.httpPort,
                startedAt: Date.now(),
                capabilities: { ...RUNNER_CAPABILITIES }
            })).catch((error) => {
                logger.debug('[API MACHINE] Failed to update runner state on connect', error)
            })

            const hubWorkspaceRoots = this.machine.metadata?.workspaceRoots
            const desiredWorkspaceRoots = this.workspaceRoots
            if (!workspaceRootsEqual(desiredWorkspaceRoots, hubWorkspaceRoots)) {
                if (desiredWorkspaceRoots?.length) {
                    console.log(`[HAPI] Syncing workspace roots to hub: ${formatWorkspaceRoots(desiredWorkspaceRoots)} (current hub value: ${formatWorkspaceRoots(hubWorkspaceRoots)})`)
                } else {
                    console.log(`[HAPI] Clearing workspace roots on hub (was: ${formatWorkspaceRoots(hubWorkspaceRoots)})`)
                }
                this.updateMachineMetadata((current) => {
                    const base = current ?? this.machine.metadata
                    if (!base) {
                        return { workspaceRoots: desiredWorkspaceRoots } as MachineMetadata
                    }
                    if (desiredWorkspaceRoots?.length) {
                        return { ...base, workspaceRoots: desiredWorkspaceRoots }
                    }
                    const { workspaceRoots: _workspaceRoots, ...rest } = base
                    return rest as MachineMetadata
                }).then(() => {
                    console.log(`[HAPI] Workspace roots synced: ${formatWorkspaceRoots(this.machine.metadata?.workspaceRoots)}`)
                }).catch((error) => {
                    console.error('[HAPI] Failed to sync workspace roots:', error instanceof Error ? error.message : error)
                })
            } else if (desiredWorkspaceRoots?.length) {
                console.log(`[HAPI] Workspace roots already up to date on hub: ${formatWorkspaceRoots(desiredWorkspaceRoots)}`)
            }

            this.startKeepAlive()
        })

        this.socket.on('disconnect', () => {
            logger.debug('[API MACHINE] Disconnected from bot')
            this.rpcHandlerManager.onSocketDisconnect()
            this.stopKeepAlive()
        })

        this.socket.on('rpc-request', async (data: { method: string; params: string; requestId?: string }, callback: (response: string) => void) => {
            callback(await this.rpcHandlerManager.handleRequest(data))
        })

        this.socket.on('rpc-cancel', ({ requestId }) => {
            this.rpcHandlerManager.cancelRequest(requestId)
        })

        this.socket.on('update', (data: Update) => {
            if (data.body.t !== 'update-machine') {
                return
            }

            const update = data.body as UpdateMachineBody
            if (update.machineId !== this.machine.id) {
                return
            }

            if (update.metadata) {
                const parsed = MachineMetadataSchema.safeParse(update.metadata.value)
                if (parsed.success) {
                    this.machine.metadata = parsed.data
                } else {
                    logger.debug('[API MACHINE] Ignoring invalid metadata update', { version: update.metadata.version })
                }
                this.machine.metadataVersion = update.metadata.version
            }

            if (update.runnerState) {
                const next = update.runnerState.value
                if (next == null) {
                    this.machine.runnerState = null
                } else {
                    const parsed = RunnerStateSchema.safeParse(next)
                    if (parsed.success) {
                        this.machine.runnerState = parsed.data
                    } else {
                        logger.debug('[API MACHINE] Ignoring invalid runnerState update', { version: update.runnerState.version })
                    }
                }
                this.machine.runnerStateVersion = update.runnerState.version
            }
        })

        this.socket.on('connect_error', (error) => {
            logger.debug(`[API MACHINE] Connection error: ${error.message}`)
            // socket.io retries the same origin forever, so cross-border
            // interference on the active entry needs our own rotation: count
            // consecutive failures and switch origins once enough pile up.
            this.connectFailureStreak += 1
            if (this.hubEntries.length > 1 && this.connectFailureStreak >= this.failoverAfter) {
                this.rotateToNextHubEntry()
            }
        })

        this.socket.on('error', (payload) => {
            logger.debug('[API MACHINE] Socket error:', payload)
        })
    }

    private startKeepAlive(): void {
        this.stopKeepAlive()
        const emitAlive = () => {
            this.socket.emit('machine-alive', {
                machineId: this.machine.id,
                time: Date.now(),
                health: collectMachineHealth()
            })
            const installedCliMtimeMs = getInstalledCliMtimeMs()
            if (
                typeof installedCliMtimeMs === 'number'
                && this.machine.metadata
                && this.machine.metadata.installedCliMtimeMs !== installedCliMtimeMs
            ) {
                void this.updateMachineMetadata((current) => ({
                    ...(current ?? this.machine.metadata!),
                    installedCliMtimeMs,
                })).catch((error) => {
                    logger.debug('[API MACHINE] Failed to refresh installedCliMtimeMs', error)
                })
            }
        }
        // Prime CPU sampling so the first heartbeat already includes CPU %.
        collectMachineHealth()
        this.keepAliveStartTimeout = setTimeout(() => {
            this.keepAliveStartTimeout = null
            emitAlive()
            this.keepAliveInterval = setInterval(emitAlive, 20_000)
        }, 50)
    }

    private stopKeepAlive(): void {
        if (this.keepAliveStartTimeout) {
            clearTimeout(this.keepAliveStartTimeout)
            this.keepAliveStartTimeout = null
        }
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval)
            this.keepAliveInterval = null
        }
    }

    /**
     * Rotates to the next hub entry after `failoverAfter` consecutive connect
     * failures and rebuilds the socket against the new origin. No-op for a
     * single-entry ring (rotation disabled).
     */
    private rotateToNextHubEntry(): void {
        if (this.hubEntries.length <= 1) return
        const previousEntry = this.hubEntries[this.activeEntryIndex]
        const failures = this.connectFailureStreak
        this.activeEntryIndex = (this.activeEntryIndex + 1) % this.hubEntries.length
        logger.debug(`[API MACHINE] rotating hub entry ${previousEntry} -> ${this.hubEntries[this.activeEntryIndex]} after ${failures} connect failures`)
        this.rebuildSocket()
    }

    /**
     * While connected through a fallback entry, arms a timer that periodically
     * tears the connection down and retries the primary entry. If the primary
     * is still unreachable the regular failure rotation carries the client
     * back around the ring to a working entry, so no extra fallback
     * bookkeeping is needed here.
     */
    private schedulePrimaryEntryRetry(): void {
        if (this.activeEntryIndex === 0) return
        if (this.primaryEntryRetryTimer) return
        this.primaryEntryRetryTimer = setTimeout(() => {
            this.primaryEntryRetryTimer = null
            const fallbackEntry = this.hubEntries[this.activeEntryIndex]
            this.activeEntryIndex = 0
            logger.debug(`[API MACHINE] retrying primary hub entry ${this.hubEntries[0]} after dwelling on fallback ${fallbackEntry}`)
            this.rebuildSocket()
        }, PRIMARY_ENTRY_RETRY_DELAY_MS)
    }

    private clearPrimaryEntryRetryTimer(): void {
        if (this.primaryEntryRetryTimer) {
            clearTimeout(this.primaryEntryRetryTimer)
            this.primaryEntryRetryTimer = null
        }
    }

    /**
     * Tears the current socket down (stopping its own reconnection loop so it
     * cannot fight the rotation) and reconnects through the active entry via
     * the shared construction path in createSocket(). Also clears every timer
     * tied to the abandoned socket so rotations can never leak them.
     */
    private rebuildSocket(): void {
        this.clearPrimaryEntryRetryTimer()
        this.stopKeepAlive()
        // The old socket's listeners are dropped on purpose: after rotation
        // they would only observe the abandoned entry's lifecycle.
        this.socket.removeAllListeners()
        this.socket.close()
        this.rpcHandlerManager.onSocketDisconnect()
        this.connectFailureStreak = 0
        this.createSocket()
    }

    shutdown(): void {
        this.stopKeepAlive()
        this.clearPrimaryEntryRetryTimer()
        // The listener holds this client, and the socket is about to close.
        setAgyCatalogChangeListener(null)
        if (this.socket) {
            this.socket.close()
        }
    }
}
