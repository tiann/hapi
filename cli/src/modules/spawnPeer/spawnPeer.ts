/**
 * Spawn a new HAPI session with a required first user message (remit).
 *
 * Machine spawn (`POST /api/machines/:id/spawn`) creates an idle composer.
 * A spawn body with `message`/`prompt`/`text` is HTTP 400
 * (`spawn_remit_not_supported`). This module is the fail-closed path:
 * spawn → optional rename → ping-peer delivery → verify at least one
 * user message. HTTP 200 + sessionId with 0 messages is a failed spawn
 * (tiann/hapi#1509).
 *
 * Shared by `hapi spawn-peer` and MCP `spawn_peer`. Same hub JWT /
 * namespace as ping-peer. Callers must not invent parallel auth.
 */

import { existsSync, statSync } from 'node:fs'
import { posix, resolve as resolvePath, win32 } from 'node:path'
import axios, { type AxiosInstance } from 'axios'
import { isObject, SESSION_NAME_MAX_LENGTH } from '@hapi/protocol'
import {
    CREATABLE_AGENT_FLAVORS,
    getPermissionModesForFlavor,
    type AgentFlavor,
    type PermissionMode
} from '@hapi/protocol/modes'
import {
    resolvePeerSpawnConfig,
    ResolvedPeerSpawnDefaultsSchema,
    type PeerSpawnDefaults,
    type ResolvedPeerSpawnDefaults
} from '@hapi/protocol/peerSpawnDefaults'
import {
    ParentStampError,
    ensureParentStamp,
    type PeerParentIdentity,
} from '@hapi/protocol/peerParentStamp'
import { configuration } from '@/configuration'
import { isPeerPostPreflightRejection, isPeerToolsDisabled, waitForPeerPoll } from '@/modules/common/peerTools'
import { getAuthToken } from '@/api/auth'
import { readSettings } from '@/persistence'
import {
    PingPeerError,
    authHeaders,
    exchangeJwt,
    extractInspectMessageSnippet,
    getPeerResource,
    pingPeer
} from '@/modules/pingPeer/pingPeer'
import {
    AmbiguousSpawnMachineError,
    isUuidMachineSelector,
    resolveSpawnMachineIdFromList,
    type HubMachineListEntry,
} from '@/modules/spawnPeer/resolveSpawnMachineId'

export type SpawnPeerErrorCode =
    | 'bad_args'
    | 'disabled'
    | 'auth_failed'
    | 'spawn_failed'
    | 'empty_session'
    | 'verify_failed'
    | 'not_found'
    | 'ambiguous'
    | 'resume_failed'
    | 'timeout'
    | 'send_failed'
    | 'apply_failed'

export class SpawnPeerError extends Error {
    readonly code: SpawnPeerErrorCode
    readonly child?:
        | 'unconfirmed'
        | { sessionId: string; remit: 'not-sent' }
        | { sessionId: string; remit: 'accepted'; localId: string }
        | { sessionId: string; remit: 'unconfirmed'; localId?: string }

    constructor(code: SpawnPeerErrorCode, message: string, child?: SpawnPeerError['child']) {
        super(message)
        this.name = 'SpawnPeerError'
        this.code = code
        this.child = child
    }
}

function unconfirmedSpawnError(detail: string): SpawnPeerError {
    return new SpawnPeerError('spawn_failed', `Spawn not confirmed: ${detail}. Check sessions before retrying.`, 'unconfirmed')
}

export type SpawnPeerStatus = NonNullable<SpawnPeerError['child']> | 'rejected'

export type SpawnPeerOptions = {
    directory: string
    message: string
    signal?: AbortSignal
    name?: string
    agent?: AgentFlavor
    model?: string
    effort?: string
    sessionType?: 'simple' | 'worktree'
    worktreeName?: string
    permissionMode?: PermissionMode
    /**
     * Already-resolved hub machine id. Prefer this in tests.
     * When omitted, falls back to `machine` then local settings.machineId.
     */
    machineId?: string
    /**
     * Optional machine selector: UUID or hostname / metadata.host / displayName.
     * Resolved via GET /api/machines (tiann/hapi#1931).
     */
    machine?: string
    /**
     * Local runner machine id (defaults to settings.machineId). Used to decide
     * cross-host dir checks and progress notes.
     */
    localMachineId?: string
    waitActiveSecs?: number
    apiUrl?: string
    accessToken?: string
    /** Skip hub settings fetch (tests). */
    hubPeerSpawnDefaults?: PeerSpawnDefaults | null
    /**
     * Base directory for relative `directory` paths (MCP session cwd).
     * Absolute directories are unchanged. Defaults to process.cwd().
     */
    cwd?: string
    /**
     * Orchestrator identity for rename-proof Parent stamp (heavygee/hapi#175).
     * When omitted, falls back to `HAPI_SESSION_ID` / `HAPI_SESSION_NAME` /
     * `HAPI_AGENT_SESSION_ID` env (in-session CLI).
     */
    parent?: PeerParentIdentity | null
    /**
     * MCP / in-session: fail closed when parent id is missing.
     * Outside-session CLI leaves this false and warns instead.
     */
    requireParent?: boolean
    http?: AxiosInstance
    sleep?: (ms: number) => Promise<void>
    now?: () => number
    onProgress?: (message: string) => void
    onChildStatus?: (child: SpawnPeerStatus) => void
}

export type SpawnPeerResult = {
    sessionId: string
    name: string
    /** The remit's ping-peer localId; unknown when its delivery call failed but the remit still landed. */
    localId?: string
    unconfirmedLocalId?: string
    flavor: AgentFlavor
}

const DEFAULT_WAIT_ACTIVE_SECS = 60
const POLL_VERIFY_MS = 1_000

const AUTH_RECOVERY_HINT =
    'On a remote runner, set HAPI_API_URL to the runner hub, and set CLI_API_TOKEN ' +
    'or run `hapi auth login` to save the token. Inside a HAPI session prefer MCP ' +
    '`spawn_peer`, which uses the session CLI credentials.'

/** Resolve parent identity from in-session env when callers omit `parent`. */
export function parentIdentityFromEnv(
    env: NodeJS.ProcessEnv = process.env
): PeerParentIdentity | null {
    const sessionId = (env.HAPI_SESSION_ID ?? '').trim()
    if (!sessionId) {
        return null
    }
    return {
        sessionId,
        name: (env.HAPI_SESSION_NAME ?? '').trim() || null,
        agentSessionId: (env.HAPI_AGENT_SESSION_ID ?? '').trim() || null,
    }
}

function resolveApiUrl(apiUrl?: string): string {
    const raw = (apiUrl ?? configuration.apiUrl).trim().replace(/\/+$/, '')
    if (!raw) {
        throw new SpawnPeerError(
            'bad_args',
            `HAPI API URL is empty. ${AUTH_RECOVERY_HINT}`
        )
    }
    return raw
}

function resolveAccessToken(accessToken?: string): string {
    let token = ''
    try {
        token = (accessToken ?? getAuthToken()).trim()
    } catch {
        token = (accessToken ?? '').trim()
    }
    if (!token) {
        throw new SpawnPeerError(
            'bad_args',
            `CLI_API_TOKEN is required (run \`hapi auth login\`). ${AUTH_RECOVERY_HINT}`
        )
    }
    return token
}

async function fetchHubMachines(
    apiUrl: string,
    jwt: string,
    http: AxiosInstance,
    signal?: AbortSignal
): Promise<HubMachineListEntry[]> {
    try {
        const response = await getPeerResource(`${apiUrl}/api/machines`, jwt, http, { signal, timeout: 10_000 })
        if (response.status < 200 || response.status >= 300) {
            throw new SpawnPeerError(
                'spawn_failed',
                `GET /api/machines failed (HTTP ${response.status})`
            )
        }
        const payload = response.data as { machines?: unknown } | unknown
        const list = isObject(payload) && Array.isArray(payload.machines)
            ? payload.machines
            : Array.isArray(payload)
                ? payload
                : null
        if (!list) {
            throw new SpawnPeerError('spawn_failed', 'GET /api/machines returned no machines list')
        }
        return list as HubMachineListEntry[]
    } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof SpawnPeerError) {
            throw error
        }
        throw new SpawnPeerError(
            'spawn_failed',
            `GET /api/machines failed (${error instanceof Error ? error.message : String(error)})`
        )
    }
}

async function resolveTargetMachineId(options: {
    machineId?: string
    machine?: string
    localMachineId: string
    apiUrl: string
    jwt: string
    http: AxiosInstance
    signal?: AbortSignal
}): Promise<string> {
    const direct = (options.machineId ?? '').trim()
    if (direct) {
        return direct
    }

    const selector = (options.machine ?? '').trim()
    if (selector) {
        // UUID passthrough without a list round-trip (matches estate wrapper).
        if (isUuidMachineSelector(selector)) {
            return selector
        }
        const machines = await fetchHubMachines(options.apiUrl, options.jwt, options.http, options.signal)
        try {
            const resolved = resolveSpawnMachineIdFromList(selector, machines)
            if (!resolved) {
                throw new SpawnPeerError(
                    'bad_args',
                    `no hub machine matched machine=${selector} (try UUID or hostname from GET /api/machines)`
                )
            }
            return resolved
        } catch (error) {
            if (error instanceof AmbiguousSpawnMachineError) {
                throw new SpawnPeerError('ambiguous', error.message)
            }
            throw error
        }
    }

    if (options.localMachineId) {
        return options.localMachineId
    }

    throw new SpawnPeerError(
        'bad_args',
        `machineId is required (run \`hapi auth login\` / start the runner). ${AUTH_RECOVERY_HINT}`
    )
}

function assertLocalSpawnDirectory(directory: string): void {
    try {
        if (!existsSync(directory) || !statSync(directory).isDirectory()) {
            throw new SpawnPeerError(
                'bad_args',
                `directory not found on this host: ${directory}`
            )
        }
    } catch (error) {
        if (error instanceof SpawnPeerError) {
            throw error
        }
        throw new SpawnPeerError(
            'bad_args',
            `directory not found on this host: ${directory}`
        )
    }
}

/**
 * True when `value` is absolute on POSIX or Windows.
 * Used for remote spawns so caller-platform `path.resolve` does not rewrite
 * foreign absolute roots (Linux→`C:\repo`, Windows→`/srv/repo`).
 */
export function isCrossPlatformAbsolutePath(value: string): boolean {
    return posix.isAbsolute(value) || win32.isAbsolute(value)
}

export type ResolveSpawnPeerDirectoryOptions = {
    cwd?: string
    /**
     * When true, preserve POSIX/Windows absolute roots for the target host.
     * When false (local spawn), use native `path.resolve` so Windows drive-less
     * rooted paths like `\repo` bind to the caller's current drive.
     */
    crossHost: boolean
}

/**
 * Resolve spawn `directory` for CLI/MCP after the target machine is known.
 */
export function resolveSpawnPeerDirectory(
    rawDirectory: string,
    options: ResolveSpawnPeerDirectoryOptions
): string {
    const trimmed = rawDirectory.trim()
    if (!trimmed) {
        return trimmed
    }
    const cwd = options.cwd
    if (options.crossHost && isCrossPlatformAbsolutePath(trimmed)) {
        return trimmed
    }
    return cwd ? resolvePath(cwd, trimmed) : resolvePath(trimmed)
}

async function fetchHubPeerSpawnDefaults(
    apiUrl: string,
    jwt: string,
    http: AxiosInstance,
    signal?: AbortSignal
): Promise<ResolvedPeerSpawnDefaults> {
    try {
        const response = await getPeerResource(`${apiUrl}/api/hub-settings`, jwt, http, { signal, timeout: 10_000 })
        if (response.status < 200 || response.status >= 300) {
            throw new SpawnPeerError('spawn_failed', 'Cannot load hub spawn defaults')
        }
        return ResolvedPeerSpawnDefaultsSchema.parse(
            (response.data as { peerSpawnDefaults?: unknown } | undefined)?.peerSpawnDefaults
        )
    } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof SpawnPeerError) {
            throw error
        }
        throw new SpawnPeerError('spawn_failed', 'Cannot load valid hub spawn defaults')
    }
}

function collapsedRemitNeedle(message: string): string {
    return message.replace(/\s+/g, ' ').trim().slice(0, 800)
}

type RemitVerifyResult = 'found' | 'absent' | 'unavailable'

async function verifySessionRemit(
    apiUrl: string,
    jwt: string,
    sessionId: string,
    message: string,
    http: AxiosInstance,
    signal?: AbortSignal
): Promise<RemitVerifyResult> {
    const needle = collapsedRemitNeedle(message)
    if (!needle) {
        return 'absent'
    }
    // Paginate oldest-ward: a busy child can push the remit off the latest
    // 50-row page before verification runs. Cap pages so a broken cursor cannot
    // loop forever (50 × 40 = 2000 messages).
    const pageLimit = 50
    const maxPages = 40
    let beforeAt: number | undefined
    let beforeSeq: number | undefined
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        if (signal?.aborted) return 'unavailable'
        let response: {
            status: number
            data?: {
                messages?: unknown
                page?: {
                    hasMore?: unknown
                    nextBeforeAt?: unknown
                    nextBeforeSeq?: unknown
                }
            }
        }
        try {
            response = await http.get(
                `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages`,
                {
                    signal,
                    headers: authHeaders(jwt),
                    params: {
                        limit: pageLimit,
                        ...(beforeAt !== undefined && beforeSeq !== undefined
                            ? { beforeAt, beforeSeq }
                            : {})
                    },
                    timeout: 20_000,
                    validateStatus: () => true
                }
            )
        } catch {
            return 'unavailable'
        }
        if (response.status < 200 || response.status >= 300) {
            return 'unavailable'
        }
        const rows = Array.isArray(response.data?.messages) ? response.data.messages : []
        for (const row of rows) {
            if (!isObject(row)) continue
            const snippet = extractInspectMessageSnippet(row.content)
            if (snippet?.role === 'user' && snippet.text.includes(needle)) {
                return 'found'
            }
        }
        const page = response.data?.page
        const hasMore = page?.hasMore === true
        const nextBeforeAt = typeof page?.nextBeforeAt === 'number' ? page.nextBeforeAt : null
        const nextBeforeSeq = typeof page?.nextBeforeSeq === 'number' ? page.nextBeforeSeq : null
        if (!hasMore || nextBeforeAt === null || nextBeforeSeq === null) {
            return 'absent'
        }
        beforeAt = nextBeforeAt
        beforeSeq = nextBeforeSeq
    }
    // Page cap hit while hasMore remained true — remit may still exist older.
    // Do not treat as observed-absent (would archive a live child).
    return 'unavailable'
}

export async function spawnPeer(options: SpawnPeerOptions): Promise<SpawnPeerResult> {
    if (isPeerToolsDisabled()) {
        throw new SpawnPeerError(
            'disabled',
            'peer session tools are disabled on this machine (HAPI_DISABLE_PEER_TOOLS is set)'
        )
    }
    const rawDirectory = (options.directory ?? '').trim()
    const onProgress = options.onProgress
    if (!rawDirectory) {
        throw new SpawnPeerError('bad_args', 'directory is required')
    }

    const parent = options.parent !== undefined
        ? options.parent
        : parentIdentityFromEnv()
    // Reject blank remits before Parent stamping. Stamping an empty body would
    // produce a non-empty "## Parent" remit and bypass the idle-session guard.
    const rawMessage = options.message ?? ''
    if (!rawMessage.trim()) {
        throw new SpawnPeerError(
            'bad_args',
            'message is required; empty remit would create an idle session'
        )
    }
    let message: string
    try {
        const stamped = ensureParentStamp(rawMessage, parent, {
            requireParent: options.requireParent === true,
        })
        message = stamped.message
        if (stamped.stamped) {
            onProgress?.(
                `stamped Parent chip /sessions/${(parent?.sessionId ?? '').trim()}`
            )
        } else if (!(parent?.sessionId ?? '').trim()) {
            onProgress?.(
                'WARNING: no parent session id - remit unattributed '
                + '(outside-session OK; in-session set HAPI_SESSION_ID or use MCP spawn_peer)'
            )
        }
    } catch (error) {
        if (error instanceof ParentStampError) {
            throw new SpawnPeerError('bad_args', error.message)
        }
        throw error
    }
    const requestedName = (options.name ?? '').trim()
    if (requestedName.length > SESSION_NAME_MAX_LENGTH) {
        throw new SpawnPeerError(
            'bad_args',
            `name must be at most ${SESSION_NAME_MAX_LENGTH} characters (hub rename max)`
        )
    }

    if (options.agent && !(CREATABLE_AGENT_FLAVORS as readonly string[]).includes(options.agent)) {
        throw new SpawnPeerError('bad_args', `unsupported agent: ${options.agent}`)
    }

    const waitActiveSecs = options.waitActiveSecs ?? DEFAULT_WAIT_ACTIVE_SECS
    if (!Number.isFinite(waitActiveSecs) || waitActiveSecs <= 0) {
        throw new SpawnPeerError('bad_args', 'waitActiveSecs must be a positive number')
    }

    const sessionType = options.sessionType ?? 'simple'
    const apiUrl = resolveApiUrl(options.apiUrl)
    const accessToken = resolveAccessToken(options.accessToken)
    const http = options.http ?? axios
    const now = options.now ?? Date.now

    const settings = await readSettings()
    const localMachineId = (options.localMachineId ?? settings.machineId ?? '').trim()
    const jwt = await exchangeJwt(apiUrl, accessToken, http, options.signal).catch((error: unknown) => {
        options.signal?.throwIfAborted()
        if (error instanceof PingPeerError) throw new SpawnPeerError('auth_failed', error.message)
        throw error
    })
    const machineId = await resolveTargetMachineId({
        machineId: options.machineId,
        machine: options.machine,
        localMachineId,
        apiUrl,
        jwt,
        http,
        signal: options.signal,
    })
    // Match estate hapi-spawn-peer.sh (`MACHINE != LOCAL_MACHINE`): empty local
    // settings.machineId still counts as not-equal, so explicit remote targets
    // skip the local dir check.
    const crossHost = machineId !== localMachineId
    // Resolve directory only after local vs remote is known:
    // - remote: preserve foreign absolute roots (mixed-OS --machine)
    // - local: native path.resolve so Windows `\repo` binds to caller drive
    // Relative paths always anchor here (MCP cwd / process.cwd), not runner cwd.
    const directory = resolveSpawnPeerDirectory(rawDirectory, {
        cwd: options.cwd,
        crossHost,
    })
    if (crossHost) {
        onProgress?.(
            `cross-machine spawn: local=${localMachineId || '(unset)'} target=${machineId} `
            + `(dir must exist on TARGET)`
        )
    } else {
        assertLocalSpawnDirectory(directory)
    }

    const hubDefaults = options.hubPeerSpawnDefaults !== undefined
        ? options.hubPeerSpawnDefaults
        : await fetchHubPeerSpawnDefaults(apiUrl, jwt, http, options.signal)
    const resolved = resolvePeerSpawnConfig({
        agent: options.agent,
        permissionMode: options.permissionMode,
        model: options.model,
        effort: options.effort
    }, hubDefaults)

    // Validate explicit permission against the resolved agent (hub default when
    // agent is omitted) — not a Claude preview before settings load.
    if (
        options.permissionMode
        && !getPermissionModesForFlavor(resolved.agent).includes(options.permissionMode)
    ) {
        throw new SpawnPeerError(
            'bad_args',
            `permission mode ${options.permissionMode} is not supported by ${resolved.agent}`
        )
    }

    const spawnBody: Record<string, unknown> = {
        directory,
        sessionType,
        agent: resolved.agent
    }
    // Pi/DSH have empty launch-permission catalogs — omit permissionMode so the
    // machine route does not 400 invalid_permission_mode on inherited default.
    if (getPermissionModesForFlavor(resolved.agent).length > 0) {
        spawnBody.permissionMode = resolved.permissionMode
    }
    if (options.worktreeName) {
        spawnBody.worktreeName = options.worktreeName
    }
    const parentSessionId = (parent?.sessionId ?? '').trim()
    if (parentSessionId) {
        // Lets the hub place the new session in the parent's group.
        spawnBody.parentSessionId = parentSessionId
    }
    if (resolved.model) {
        spawnBody.model = resolved.model
    }
    if (resolved.effort) {
        if (resolved.agent === 'codex' || resolved.agent === 'opencode') {
            spawnBody.modelReasoningEffort = resolved.effort
        } else {
            spawnBody.effort = resolved.effort
        }
    }

    onProgress?.(`spawning agent=${resolved.agent} permission=${resolved.permissionMode} type=${sessionType} dir=${directory}`)
    options.signal?.throwIfAborted()
    options.onChildStatus?.('unconfirmed')
    const spawnResponse = await http.post(
        `${apiUrl}/api/machines/${encodeURIComponent(machineId)}/spawn`,
        spawnBody,
        {
            headers: authHeaders(jwt),
            timeout: 60_000,
            validateStatus: () => true
        }
    ).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error)
        throw unconfirmedSpawnError(detail)
    })
    const spawnData = spawnResponse.data as {
        type?: string
        sessionId?: string
        message?: string
        error?: string
        code?: string
        childStarted?: boolean
    } | undefined
    const sessionId = typeof spawnData?.sessionId === 'string' ? spawnData.sessionId.trim() : ''
    if (
        spawnResponse.status < 200
        || spawnResponse.status >= 300
        || spawnData?.type !== 'success'
        || !sessionId
    ) {
        const detail = spawnData?.message
            || spawnData?.error
            || (spawnData?.type === 'success' && !sessionId ? 'spawn returned no sessionId' : `HTTP ${spawnResponse.status}`)
        const rejected = isPeerPostPreflightRejection(spawnResponse.status)
            || spawnData?.childStarted === false
            || spawnData?.code === 'runner_upgrade_required'
            || spawnData?.code === 'hub_spawn_defaults_unavailable'
        if (!rejected) throw unconfirmedSpawnError(detail)
        options.onChildStatus?.('rejected')
        throw new SpawnPeerError('spawn_failed', `spawn failed: ${detail}`)
    }
    options.onChildStatus?.({ sessionId, remit: 'not-sent' })
    onProgress?.(`spawned ${sessionId}`)
    const throwIfSpawnCancelled = () => {
        if (options.signal?.aborted) {
            throw new SpawnPeerError(
                'send_failed',
                `Spawn cancelled before remit delivery; left child running - inspect or archive ${sessionId}`,
                { sessionId, remit: 'not-sent' }
            )
        }
    }
    throwIfSpawnCancelled()

    let renamed = false
    if (requestedName) {
        try {
            const renameResponse = await http.patch(
                `${apiUrl}/api/sessions/${encodeURIComponent(sessionId)}`,
                { name: requestedName },
                {
                    signal: options.signal,
                    headers: authHeaders(jwt),
                    timeout: 10_000,
                    validateStatus: () => true
                }
            )
            if (renameResponse.status >= 200 && renameResponse.status < 300 && renameResponse.data?.ok === true) {
                renamed = true
                onProgress?.(`renamed → ${requestedName}`)
            } else {
                onProgress?.('rename failed (continuing to deliver remit)')
            }
        } catch {
            onProgress?.('rename failed (continuing to deliver remit)')
        }
    }

    throwIfSpawnCancelled()
    onProgress?.(`delivering remit (${message.length} chars) via ping-peer path...`)
    let pingResult: { sessionId: string; name: string; localId: string } | undefined
    let deliveryError: unknown
    try {
        pingResult = await pingPeer({
            sessionId,
            message,
            waitActiveSecs,
            waitForInitialActive: true,
            // The remit targets a session this call just created.
            wake: true,
            apiUrl,
            accessToken,
            http,
            sleep: options.sleep,
            now,
            onProgress,
            onSubmission: ({ localId, acceptance }) => {
                if (acceptance === 'rejected') options.onChildStatus?.({ sessionId, remit: 'not-sent' })
                else options.onChildStatus?.({ sessionId, localId, remit: acceptance === 'confirmed' ? 'accepted' : 'unconfirmed' })
            },
            signal: options.signal
        })
    } catch (error) {
        if (options.signal?.aborted && error === options.signal.reason) throwIfSpawnCancelled()
        deliveryError = error
    }

    const submission = deliveryError instanceof PingPeerError ? deliveryError.submission : undefined
    const accepted = pingResult ?? (submission?.acceptance === 'confirmed' ? submission : undefined)
    let child: SpawnPeerError['child']
    if (accepted) {
        child = { sessionId, remit: 'accepted', localId: accepted.localId }
    } else if (deliveryError instanceof PingPeerError && !submission) {
        child = { sessionId, remit: 'not-sent' }
    } else {
        child = { sessionId, remit: 'unconfirmed', localId: submission?.localId }
    }
    const deadline = now() + waitActiveSecs * 1000
    // Failure path never auto-archives (remit POST may still land). Poll only
    // to recover a late-visible remit; unread GETs must not look like success.
    // Classify from the *final* verify result: an earlier empty read must not
    // stick as empty_session once later transcript GETs become unavailable.
    let lastVerify: Exclude<RemitVerifyResult, 'found'> | null = null
    while (now() <= deadline) {
        const verify = await verifySessionRemit(apiUrl, jwt, sessionId, message, http, options.signal)
        if (verify === 'found') {
            return {
                sessionId,
                name: renamed
                    ? requestedName
                    : pingResult?.name || sessionId.slice(0, 8),
                localId: pingResult?.localId,
                unconfirmedLocalId: submission?.acceptance === 'unknown' ? submission.localId : undefined,
                flavor: resolved.agent
            }
        }
        lastVerify = verify
        if (options.signal?.aborted || now() >= deadline) {
            break
        }
        await waitForPeerPoll(POLL_VERIFY_MS, options)
    }

    if (lastVerify !== 'absent') {
        throw new SpawnPeerError(
            'verify_failed',
            `could not verify remit for ${sessionId} (transcript unread); `
            + `left child running - inspect or archive ${sessionId} before retrying spawn-peer`,
            child
        )
    }

    // Never auto-archive on the failure path. A timed-out remit POST (or a
    // TOCTOU gap between an empty read and archive) can still land work on
    // the child; killing it would destroy an in-flight peer. Leave the id
    // for the caller to inspect / archive.
    const leaveRunning =
        `left child running - inspect or archive ${sessionId} before retrying spawn-peer`
    if (deliveryError) {
        if (deliveryError instanceof SpawnPeerError) {
            throw new SpawnPeerError(deliveryError.code, `${deliveryError.message}; ${leaveRunning}`, child)
        }
        if (deliveryError instanceof PingPeerError) {
            // Remit delivery passes wake, so 'inactive' only means the child never stayed up.
            const code = deliveryError.code === 'inactive' ? 'send_failed' : deliveryError.code
            throw new SpawnPeerError(code, `${deliveryError.message}; ${leaveRunning}`, child)
        }
        throw new SpawnPeerError(
            'send_failed',
            `${deliveryError instanceof Error ? deliveryError.message : String(deliveryError)}; ${leaveRunning}`,
            child
        )
    }
    throw new SpawnPeerError(
        'empty_session',
        `session ${sessionId} still has no user message after remit delivery (empty shell); ${leaveRunning}`,
        child
    )
}

export function exitCodeForSpawnPeerError(error: SpawnPeerError): number {
    switch (error.code) {
        case 'bad_args':
        case 'disabled':
        case 'auth_failed':
        case 'not_found':
        case 'ambiguous':
            return 2
        case 'spawn_failed':
        case 'resume_failed':
            return 3
        case 'timeout':
        case 'send_failed':
        case 'apply_failed':
        case 'empty_session':
        case 'verify_failed':
            return 4
        default:
            return 1
    }
}
