import { requireGrokExecutable } from './grokCommand'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'

import { ApiClient } from '@/api/api'
import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentState, MachineMetadata, Metadata, Session } from '@/api/types'
import { getInstalledCliMtimeMs, notifyRunnerSessionStarted, startedCliMtimeMs as processStartedCliMtimeMs } from '@/runner/controlClient'
import { readSettings } from '@/persistence'
import { configuration } from '@/configuration'
import { logger } from '@/ui/logger'
import { runtimePath } from '@/projectPath'
import { getInvokedCwd } from '@/utils/invokedCwd'
import { getProcessStartMarker } from '@/utils/process'
import { discoverGitCommonDir, readWorktreeEnv } from '@/utils/worktreeEnv'
import { getArchivedFork, getNativeIdFields, isKnownFlavor } from '@hapi/protocol'
import { CURRENT_MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import { exportHapiSessionEnv } from '@/agent/hapiSessionEnv'
import packageJson from '../../package.json'

export { HAPI_SESSION_ID_ENV, exportHapiSessionEnv, exportHapiHubAuthEnv } from '@/agent/hapiSessionEnv'

export type SessionStartedBy = 'runner' | 'terminal'

/** Matches shared CreateOrLoadSessionRequestSchema `id`. */
const HubReservedSessionIdSchema = z.string().uuid()

export type SessionBootstrapOptions = {
    reportStarted?: boolean
    /** Multi-session workers inject session identity into each child, never process.env. */
    exportSessionEnv?: boolean
    flavor: string
    startedBy?: SessionStartedBy
    workingDirectory?: string
    tag?: string
    /**
     * Hub-preallocated / runner-stamped id for a *fresh* create bootstrap.
     * Passed as `getOrCreateSession({ id })` so create-time metadata still runs
     * while binding the reserved row. Distinct from reopen via
     * `bootstrapExistingSession` / `--existing-session-id`.
     *
     * Must be a UUID (hub create schema). Non-UUID stamps (legacy HTTP spawn
     * hints) stay reap-only: argv retains the id, create mints a new hub row.
     */
    reservedSessionId?: string
    agentState?: AgentState | null
    model?: string
    modelReasoningEffort?: string
    effort?: string
    metadataOverrides?: Partial<Metadata>
}

/** Hub create/load accepts optional `id` only as UUID — match that gate. */
export function resolveReservedHubSessionId(reservedSessionId: string | undefined): string | undefined {
    if (!reservedSessionId) return undefined
    const parsed = HubReservedSessionIdSchema.safeParse(reservedSessionId)
    if (!parsed.success) {
        logger.debug(
            `[START] Ignoring non-UUID reservedSessionId for create bind (reap stamp only): ${reservedSessionId}`
        )
        return undefined
    }
    return parsed.data
}

export type SessionBootstrapResult = {
    api: ApiClient
    session: ApiSessionClient
    sessionInfo: Session
    metadata: Metadata
    machineId: string
    startedBy: SessionStartedBy
    workingDirectory: string
}

export function buildMachineMetadata(options?: {
    workspaceRoots?: string[]
    startedCliMtimeMs?: number
    /**
     * Only the long-lived runner daemon may advertise machine RPC capabilities
     * and CLI mtimes. Terminal/lazy/existing session bootstraps must omit this
     * so a newer CLI session cannot paint an old connected runner as current
     * (#1108 bot Major).
     */
    asRunner?: boolean
}): MachineMetadata {
    const installedCliMtimeMs = getInstalledCliMtimeMs()
    const startedCliMtimeMs = options?.startedCliMtimeMs ?? installedCliMtimeMs
    const base: MachineMetadata = {
        host: process.env.HAPI_HOSTNAME || os.hostname(),
        platform: os.platform(),
        happyCliVersion: packageJson.version,
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir: runtimePath(),
        workspaceRoots: options?.workspaceRoots,
    }
    if (!options?.asRunner) {
        return base
    }
    return {
        ...base,
        capabilities: [...CURRENT_MACHINE_CAPABILITIES],
        ...(typeof startedCliMtimeMs === 'number' ? { startedCliMtimeMs } : {}),
        ...(typeof installedCliMtimeMs === 'number' ? { installedCliMtimeMs } : {}),
        // Always boolean so hub merge can clear a prior true on unsupervised restart.
        supervisedRestart: process.env.HAPI_RUNNER_SUPERVISED === '1',
    }
}

/**
 * realpath() of `dir`, for the hub/client-side canonical grouping key
 * (tiann/hapi#2978) — never for display. On failure (deleted directory,
 * permissions, a transient FS hiccup) this returns undefined rather than
 * falling back to the unresolved `dir`: a fallback value written under a
 * field named "canonical" would silently reintroduce the exact
 * symlink-spelling bug this field exists to fix, just dressed up as
 * resolved. Omitting it instead means the caller has no canonical key for
 * this write, and grouping falls back to the existing logical-path heuristic
 * for that row — unchanged, never worse, behavior.
 */
function realpathOrUndefined(dir: string): string | undefined {
    try {
        return realpathSync(dir)
    } catch {
        return undefined
    }
}

/**
 * canonicalProjectKey's basis for `directory` — git's own common directory
 * for the repo `directory` belongs to. Omits the key entirely when
 * `directory` isn't part of any git repository: the field is deliberately
 * git-repository-only. A plain folder with no git has no project identity
 * to report, and absent is the honest answer there, not a path-shaped
 * substitute.
 *
 * Deliberately does not branch on "is `directory` a linked worktree":
 * discoverGitCommonDir() returns the identical value whether `directory` is
 * a repo's primary checkout or any linked worktree of it, verified by
 * direct repro against two real, previously-reported sessions of the same
 * project — one with no worktree metadata, one a linked worktree — so
 * there is no separate "worktree" case to handle, and no primary-checkout
 * *path* to locate or guess at all. An earlier version of this function did
 * branch on that distinction and fell back to realpathing `directory`
 * itself for the non-worktree case; that passed every synthetic fixture
 * because none of them ever compared a non-worktree directory against a
 * worktree of the *same* repo, and it left the originally-reported bug
 * exactly as broken, one path segment short of the worktree case's answer.
 *
 * Rediscovers fresh via git rather than trusting any worktree info already
 * attached to the session's metadata, for the same reason: that metadata's
 * worktree can describe a directory other than `directory` itself (e.g.
 * attaching a Codex thread passes that thread's own cwd, which can differ
 * entirely from whatever repo the attaching CLI process happens to be
 * invoked from).
 *
 * An earlier version fell back to `realpath(directory)` when `directory`
 * was genuinely, permanently not a git repository, reasoning that fact is
 * stable across invocations — which it is — so it can never disagree with
 * *itself*. What it missed: `git init` on an existing working directory is
 * an ordinary workflow, not an edge case, and it's a state *change*, not a
 * failure — a session before `git init` got `realpath(directory)`; a
 * session after got the real git-common-dir value. Two present,
 * non-matching keys for the literal same directory, confirmed by direct
 * repro before reverting this. The pre-existing path heuristic groups both
 * sessions today (their `path` is identical either way); this field would
 * have silently un-grouped them the moment someone added version control —
 * not a transient disagreement to weigh against a benefit, but a routine
 * action breaking grouping that already worked. The symlink-collapse
 * benefit this fallback bought for plain, non-git folders was real but
 * weaker than the cost: multi-spelling confusion is a property of
 * worktrees and submodules (what #2978 is actually about), not of
 * ordinary working directories, so losing it for non-git folders gives up
 * little while closing a routine-workflow regression.
 */
function resolveProjectCanonicalKey(directory: string): string | undefined {
    const gitCommonDir = discoverGitCommonDir(directory)
    if (gitCommonDir === null || gitCommonDir === undefined) return undefined
    return realpathOrUndefined(gitCommonDir)
}

export function buildSessionMetadata(options: {
    flavor: string
    startedBy: SessionStartedBy
    workingDirectory: string
    machineId: string
    now?: number
    metadataOverrides?: Partial<Metadata>
}): Metadata {
    const happyLibDir = runtimePath()
    const worktreeInfo = readWorktreeEnv()
    const now = options.now ?? Date.now()

    const metadata: Metadata = {
        path: options.workingDirectory,
        host: process.env.HAPI_HOSTNAME || os.hostname(),
        version: packageJson.version,
        startedCliMtimeMs: processStartedCliMtimeMs,
        os: os.platform(),
        machineId: options.machineId,
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir,
        happyToolsDir: resolve(happyLibDir, 'tools', 'unpacked'),
        startedFromRunner: options.startedBy === 'runner',
        hostPid: process.pid,
        // Proves which process generation owns hostPid: the runner adopts an
        // untracked runner-started webhook only when this matches the live
        // PID. It never reads the marker of a terminal session, so skip the
        // probe there (on Windows it is a synchronous PowerShell spawn).
        ...(options.startedBy === 'runner'
            ? { hostStartMarker: getProcessStartMarker(process.pid) ?? undefined }
            : {}),
        startedBy: options.startedBy,
        lifecycleState: 'running',
        lifecycleStateSince: now,
        flavor: options.flavor,
        capabilities: {
            terminal: true
        },
        worktree: worktreeInfo ?? undefined,
        ...options.metadataOverrides
    }
    // Computed from metadata.path (post-override), not options.workingDirectory:
    // an override that carries its own `path` must get a key describing THAT
    // directory, not the one this bootstrap was invoked with — the same
    // present-but-wrong-pairing risk this field exists to avoid everywhere
    // else, just at the write site instead of merge/reopen.
    const canonicalProjectKey = resolveProjectCanonicalKey(metadata.path)
    if (canonicalProjectKey) {
        metadata.canonicalProjectKey = canonicalProjectKey
    } else {
        delete metadata.canonicalProjectKey
    }
    // The confirmation describes one launch and an ACP-confirmed native id.
    // No caller may preseed it, including metadata overrides.
    delete metadata.dshConfirmedNativeId
    return metadata
}

/** A Codex row the pre-shared launcher ran: its stored rows lack stable replay ids (#2086). */
export function isPreSharedCodexRow(metadata: Metadata | null | undefined): boolean {
    return metadata?.codexSessionId !== undefined && metadata.hostPid !== undefined && !metadata.capabilities?.concurrentClients
}

function pickExistingSessionMetadata(metadata: Metadata | null | undefined): Partial<Metadata> {
    if (!metadata) return {}

    const preserved: Partial<Metadata> = {}

    if (metadata.name !== undefined) preserved.name = metadata.name
    if (metadata.summary !== undefined) preserved.summary = metadata.summary
    if (metadata.acpManualTitle !== undefined) preserved.acpManualTitle = metadata.acpManualTitle
    // Resume ids survive a reopen; a DSH confirmation is scoped to one launch.
    for (const field of getNativeIdFields()) {
        if (metadata[field] !== undefined) preserved[field] = metadata[field]
    }
    if (metadata.claudeSessionIdHistory !== undefined) preserved.claudeSessionIdHistory = metadata.claudeSessionIdHistory
    // Fresh SessionStart can persist an id before the first transcript exists.
    // Dropping this on reopen would make the hub treat that id as a missing
    // resume target and refuse to spawn.
    if (metadata.claudeAwaitingTranscript !== undefined) {
        preserved.claudeAwaitingTranscript = metadata.claudeAwaitingTranscript
    }
    if (metadata.claudePendingForkSourceId !== undefined) {
        preserved.claudePendingForkSourceId = metadata.claudePendingForkSourceId
    }
    if (metadata.claudePendingForkResumeAt !== undefined) {
        preserved.claudePendingForkResumeAt = metadata.claudePendingForkResumeAt
    }
    if (metadata.codexRuntime !== undefined) preserved.codexRuntime = metadata.codexRuntime
    if (metadata.codexSourceSessionId !== undefined) preserved.codexSourceSessionId = metadata.codexSourceSessionId
    if (metadata.grokCommand !== undefined) preserved.grokCommand = metadata.grokCommand
    if (metadata.cursorSessionProtocol !== undefined) preserved.cursorSessionProtocol = metadata.cursorSessionProtocol
    if (metadata.piResumeAttempt !== undefined) preserved.piResumeAttempt = metadata.piResumeAttempt
    if (metadata.ptyResumeAttempt !== undefined) preserved.ptyResumeAttempt = metadata.ptyResumeAttempt
    if (metadata.preferredPermissionMode !== undefined) preserved.preferredPermissionMode = metadata.preferredPermissionMode
    if (metadata.tools !== undefined) preserved.tools = metadata.tools
    if (metadata.slashCommands !== undefined) preserved.slashCommands = metadata.slashCommands
    if (metadata.worktree !== undefined) preserved.worktree = metadata.worktree
    // Preserve cached Pi model list so the web can show models immediately
    // on inactive-session view without waiting for an RPC round-trip.
    if (metadata.piAvailableModels !== undefined) preserved.piAvailableModels = metadata.piAvailableModels
    // Preserve provider-qualified Pi model selection (disambiguates duplicate modelIds).
    if (metadata.piSelectedModel !== undefined) preserved.piSelectedModel = metadata.piSelectedModel
    // Preserve structured PR links across resume/bootstrap rebuilds (tiann/hapi#1160).
    if (metadata.externalRefs !== undefined) preserved.externalRefs = metadata.externalRefs
    if (metadata.conversationHistoryPoints !== undefined) {
        preserved.conversationHistoryPoints = metadata.conversationHistoryPoints
    }
    if (metadata.conversationHistoryIndexes !== undefined) {
        preserved.conversationHistoryIndexes = metadata.conversationHistoryIndexes
    }
    if (metadata.opencodeHistoryCheckpoint !== undefined) preserved.opencodeHistoryCheckpoint = metadata.opencodeHistoryCheckpoint
    if (metadata.opencodeRewind !== undefined) preserved.opencodeRewind = metadata.opencodeRewind
    if (metadata.opencodeWorkerId !== undefined) preserved.opencodeWorkerId = metadata.opencodeWorkerId
    if (metadata.opencodeForkPending !== undefined) preserved.opencodeForkPending = metadata.opencodeForkPending
    if (metadata.conversationHistoryTurns !== undefined) {
        preserved.conversationHistoryTurns = metadata.conversationHistoryTurns
    }
    // A Codex row the pre-shared launcher ran has rows without stable replay
    // ids. Mark it in the same write that sets concurrentClients, so an
    // interrupted first bind still captures its stored turns (#2086). A row
    // the hub created and no launcher ran yet (archived-fork child) has no
    // hostPid and still needs its history imported by replay.
    if (metadata.codexLegacyTurns !== undefined) {
        preserved.codexLegacyTurns = metadata.codexLegacyTurns
    } else if (isPreSharedCodexRow(metadata)) {
        preserved.codexLegacyTurns = {}
    }
    if (metadata.conversationHistoryEntryIds !== undefined) {
        preserved.conversationHistoryEntryIds = metadata.conversationHistoryEntryIds
    }
    if (metadata.conversationHistoryDiverged !== undefined) {
        preserved.conversationHistoryDiverged = metadata.conversationHistoryDiverged
    }
    // Durable pending-rewind intent: the hub truncated at rewind-RPC success
    // and the CLI re-arms the native boundary on every start until the dropped
    // turns leave the active chain. Dropping it on reopen/resume would resume
    // the un-rewound JSONL tail while the hub transcript stays truncated.
    // `hubCutApplied` is hub-owned state: the reopen reduce runs with an
    // expectedVersion of 0, so syncing a hub-controlled field that this
    // process did not author risks resurrecting a cut commitment after the
    // hub's transcript was reset.
    if (metadata.claudeRewind !== undefined) {
        preserved.claudeRewind = metadata.claudeRewind.hubCutApplied === true
            ? { ...metadata.claudeRewind, hubCutApplied: undefined }
            : metadata.claudeRewind
    }
    if (metadata.forkedFrom !== undefined) {
        preserved.forkedFrom = metadata.forkedFrom
    }
    if (metadata.capabilities?.conversationHistory !== undefined) {
        preserved.capabilities = {
            ...preserved.capabilities,
            conversationHistory: metadata.capabilities.conversationHistory
        }
    }

    return preserved
}

async function getMachineIdOrExit(): Promise<string> {
    const settings = await readSettings()
    const machineId = settings?.machineId
    if (!machineId) {
        console.error(`[START] No machine ID found in settings, which is unexpected since authAndSetupMachineIfNeeded should have created it. Please report this issue on ${packageJson.bugs}`)
        process.exit(1)
    }
    logger.debug(`Using machineId: ${machineId}`)
    return machineId
}

async function reportSessionStarted(sessionId: string, metadata: Metadata): Promise<void> {
    try {
        logger.debug(`[START] Reporting session ${sessionId} to runner`)
        const result = await notifyRunnerSessionStarted(sessionId, metadata)
        if (result?.error) {
            logger.debug(`[START] Failed to report to runner (may not be running):`, result.error)
        } else {
            logger.debug(`[START] Reported session ${sessionId} to runner`)
        }
    } catch (error) {
        logger.debug('[START] Failed to report to runner (may not be running):', error)
    }
}

export async function bootstrapSession(options: SessionBootstrapOptions): Promise<SessionBootstrapResult> {
    const workingDirectory = options.workingDirectory ?? getInvokedCwd()
    const startedBy = options.startedBy ?? 'terminal'
    const sessionTag = options.tag ?? randomUUID()
    const agentState = options.agentState === undefined ? {} : options.agentState
    const reservedHubId = resolveReservedHubSessionId(options.reservedSessionId)

    const api = await ApiClient.create()

    const machineId = await getMachineIdOrExit()
    await api.getOrCreateMachine({
        machineId,
        metadata: buildMachineMetadata()
    })

    const metadata = buildSessionMetadata({
        flavor: options.flavor,
        startedBy,
        workingDirectory,
        machineId,
        metadataOverrides: options.metadataOverrides
    })

    const sessionInfo = await api.getOrCreateSession({
        ...(reservedHubId
            ? { id: reservedHubId, adopt: true as const }
            : {}),
        tag: sessionTag,
        metadata,
        state: agentState,
        model: options.model,
        modelReasoningEffort: options.modelReasoningEffort,
        effort: options.effort
    })

    if (reservedHubId && sessionInfo.id !== reservedHubId) {
        throw new Error(
            `Hub returned unexpected session id ${sessionInfo.id} (reserved ${reservedHubId})`
        )
    }

    const session = api.sessionSyncClient(sessionInfo)

    if (options.exportSessionEnv !== false) exportHapiSessionEnv(sessionInfo.id)

    if (options.reportStarted !== false) await reportSessionStarted(sessionInfo.id, metadata)

    return {
        api,
        session,
        sessionInfo,
        metadata,
        machineId,
        startedBy,
        workingDirectory
    }
}

export async function bootstrapLazySession(options: SessionBootstrapOptions): Promise<SessionBootstrapResult> {
    const workingDirectory = options.workingDirectory ?? getInvokedCwd()
    const startedBy = options.startedBy ?? 'terminal'
    if (startedBy !== 'terminal') {
        throw new Error('Lazy session bootstrap is only supported for terminal sessions')
    }

    const api = await ApiClient.create()
    const machineId = await getMachineIdOrExit()
    const machineMetadata = buildMachineMetadata()
    const metadata = buildSessionMetadata({
        flavor: options.flavor,
        startedBy,
        workingDirectory,
        machineId,
        metadataOverrides: options.metadataOverrides
    })
    const agentState = options.agentState === undefined ? {} : options.agentState
    const now = Date.now()
    const requestedId = randomUUID()
    const sessionTag = options.tag ?? randomUUID()
    const sessionInfo: Session = {
        id: requestedId,
        namespace: 'pending',
        seq: 0,
        createdAt: now,
        updatedAt: now,
        active: false,
        activeAt: now,
        metadata,
        metadataVersion: 0,
        agentState,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: now,
        todos: [],
        model: options.model ?? null,
        modelReasoningEffort: options.modelReasoningEffort ?? null,
        effort: options.effort ?? null,
        serviceTier: null,
        permissionMode: undefined,
        collaborationMode: undefined
    }

    const session = api.sessionSyncClient(sessionInfo, {
        materialize: async (snapshot, signal) => {
            const materialized = await api.getOrCreateSession({
                id: requestedId,
                tag: sessionTag,
                metadata: snapshot.metadata ?? metadata,
                state: snapshot.agentState,
                model: options.model,
                modelReasoningEffort: options.modelReasoningEffort,
                effort: options.effort,
                machine: {
                    id: machineId,
                    metadata: machineMetadata
                },
                timeoutMs: 10_000,
                signal
            })
            if (materialized.id !== requestedId) {
                throw new Error(`Hub returned unexpected session id ${materialized.id}`)
            }
            return materialized
        },
        onMaterialized: (materialized, snapshot) => {
            // Export only after the hub row exists. Exporting the provisional id at
            // bootstrap lets agents inherit HAPI_SESSION_ID before GET /api/sessions/:id
            // can resolve (and before hapiMcpUrl is persisted) — #1119 / PR #1121 Major.
            if (options.exportSessionEnv !== false) exportHapiSessionEnv(materialized.id)
            void reportSessionStarted(materialized.id, snapshot.metadata ?? metadata)
        }
    })

    return {
        api,
        session,
        sessionInfo,
        metadata,
        machineId,
        startedBy,
        workingDirectory
    }
}

export async function bootstrapExistingSession(options: {
    reportStarted?: boolean
    exportSessionEnv?: boolean
    sessionId: string
    flavor: string
    startedBy?: SessionStartedBy
    workingDirectory: string
    metadataOverrides?: Partial<Metadata>
    requireMetadataFlush?: (metadata: Metadata | null | undefined) => boolean
}): Promise<SessionBootstrapResult> {
    const startedBy = options.startedBy ?? 'terminal'
    const api = await ApiClient.create()
    const machineId = await getMachineIdOrExit()

    await api.getOrCreateMachine({
        machineId,
        metadata: buildMachineMetadata()
    })

    const sessionInfo = await api.getSession(options.sessionId)
    // Reopening under another agent would rewrite the stored flavor and send new
    // turns to that agent's transcript. Treat a missing or unknown flavor as
    // unowned, so those rows can still be reopened.
    const storedFlavor = sessionInfo.metadata?.flavor
    if (isKnownFlavor(storedFlavor) && storedFlavor !== options.flavor) {
        throw new Error(
            `HAPI session ${options.sessionId} belongs to ${storedFlavor}; refuse to reopen it as ${options.flavor}`
        )
    }
    if (sessionInfo.metadata?.codexRuntime?.kind === 'attached') {
        if (options.metadataOverrides?.codexRuntime?.kind !== 'attached') {
            throw new Error('Externally attached Codex sessions require hapi attach, not an owned cold resume')
        }
        if (sessionInfo.metadata.conversationHistoryDiverged) {
            throw new Error('Native history changed; use hapi attach --new-view to create a fresh projection')
        }
    }
    // Shared Codex cold-resume calls bootstrap while holding native ownership.
    // The source reservation outlives the native fork through child startup.
    if (getArchivedFork(options.flavor) === 'codex-runner' && sessionInfo.metadata?.codexArchivedFork) {
        throw new Error(`HAPI session ${options.sessionId} has a pending archived fork; retry that fork before resuming the source`)
    }
    // Fail before the startup webhook, or the caller sees a successful reopen
    // followed by a crashed session.
    if (options.flavor === 'grok') requireGrokExecutable(sessionInfo.metadata?.grokCommand)
    // #1911 M1 belt: match hub merge-preserve scope — only hub-authored archive.
    // CLI self-archive (archivedBy=cli) must still reopen; hub clears before spawn
    // for intentional revive. CAS closed hub-side (success+preserve + ack EXIT).
    if (
        sessionInfo.metadata?.lifecycleState === 'archived'
        && sessionInfo.metadata?.archivedBy === 'hub'
    ) {
        throw new Error(
            `HAPI session ${options.sessionId} is hub-archived; refuse --existing-session-id reopen `
            + '(use hub reopen to clear archive metadata first)'
        )
    }
    const baseMetadata = buildSessionMetadata({
        flavor: options.flavor,
        startedBy,
        workingDirectory: options.workingDirectory,
        machineId
    })
    const buildUpdatedMetadata = (current: Metadata | null | undefined): Metadata => {
        const preserved = pickExistingSessionMetadata(current)
        const updated: Metadata = {
            ...baseMetadata,
            ...preserved,
            ...options.metadataOverrides,
            capabilities: {
                ...baseMetadata.capabilities,
                ...preserved.capabilities,
                ...options.metadataOverrides?.capabilities
            }
        }
        // canonicalProjectKey on baseMetadata was computed against
        // options.workingDirectory, but preserved fields or metadataOverrides
        // can replace updated.path with a different directory afterward.
        // Recompute from updated.path itself — resolveProjectCanonicalKey
        // rediscovers the worktree fresh rather than reusing any value
        // already attached to the metadata, so there's no stale basis to
        // carry forward in the first place.
        //
        // Reuse baseMetadata's own already-computed value when updated.path
        // hasn't actually moved from options.workingDirectory, rather than
        // re-running the git subprocess chain: buildUpdatedMetadata can be
        // invoked more than once per bootstrap (this call, then again as
        // session.updateMetadata's callback, possibly repeated on a CAS
        // retry), and updated.path is the same value every time unless a
        // caller's metadataOverrides genuinely replaces it.
        const finalCanonicalProjectKey = updated.path === baseMetadata.path
            ? baseMetadata.canonicalProjectKey
            : resolveProjectCanonicalKey(updated.path)
        if (finalCanonicalProjectKey) {
            updated.canonicalProjectKey = finalCanonicalProjectKey
        } else {
            delete updated.canonicalProjectKey
        }
        // A reopen invalidates any earlier confirmation before ACP reopens the
        // native session, including one supplied through metadata overrides.
        delete updated.dshConfirmedNativeId
        return updated
    }
    const metadata = buildUpdatedMetadata(sessionInfo.metadata)

    const session = api.sessionSyncClient(sessionInfo)
    session.updateMetadata(buildUpdatedMetadata)
    if (options.requireMetadataFlush?.(sessionInfo.metadata) && !await session.flushMetadata()) {
        throw new Error('Unable to persist existing-session metadata')
    }

    if (options.exportSessionEnv !== false) exportHapiSessionEnv(sessionInfo.id)

    if (options.reportStarted !== false) await reportSessionStarted(sessionInfo.id, metadata)

    return {
        api,
        session,
        sessionInfo,
        metadata,
        machineId,
        startedBy,
        workingDirectory: options.workingDirectory
    }
}
