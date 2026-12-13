import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { z } from 'zod'
import { logger } from '@/ui/logger'
import { bootstrapSession, type SessionBootstrapResult } from '@/agent/sessionFactory'
import { ZCodeDaemonClient, ZCodeDaemonRpcError } from '../zcodeDaemonClient'

/**
 * ZCode external-engine bridge worker (path A live sync) — the zcode-flavor
 * analogue of `codex/shared/attached.ts`.
 *
 * The codex bridge attaches to the desktop daemon's `app-server-control.sock`
 * (a same-user unix socket) and drives it with `CodexAppServerClient` (JSON-RPC
 * over WS). The zcode daemon instead exposes **ChannelServer RPC over WS `/ws`**
 * (SocketProtocol binary frames — see `zcodeDaemonClient.ts`), and the session
 * surface is the `zcode-agent` / `zcode-session` channels (listSessions /
 * sendPrompt / readSession / readSessionEvents / interruptSession / …).
 *
 * Like codex, this is ONE independent bridge worker: it never starts, configures,
 * archives or kills the external engine. The session must already be loaded in
 * the owning desktop; HAPI will not cold-resume it.
 *
 * Endpoint resolution: `~/.zcode/server/run/status.json` (port) + `ingress-token`
 * (Bearer). The daemon's WS `/ws` is loopback-only, same-user, token-gated.
 *
 * Protocol/feasibility source: docs/PATH_A_ZCODE_DAEMON_SOCKET.md (截 1) +
 * docs/PATH_A截2_HOST_LOCAL1_PROTOCOL.md (截 2 ① subagent).
 */

// ---------------------------------------------------------------------------
// options
// ---------------------------------------------------------------------------

export const ZcodeAttachedOptionsSchema = z
    .object({
        /** `ws://host:port/ws`; resolved from status.json when omitted. */
        endpoint: z.string().min(1).optional(),
        /** Bearer token; read from ingress-token when omitted. */
        token: z.string().min(1).optional(),
        /** Native session id to attach (e.g. `sess_18054d6e-…`). */
        sessionId: z.string().min(1),
        /** Workspace the session lives in (the daemon resolves dirs by this). */
        workspacePath: z.string().min(1),
        /** Channel for session calls; `zcode-agent` (CLI 8) or `zcode-session` (App 12). */
        channel: z.enum(['zcode-agent', 'zcode-session']).optional(),
        startedBy: z.enum(['runner', 'terminal']).optional(),
    })
    .strict()

export type ZcodeAttachedOptions = z.infer<typeof ZcodeAttachedOptionsSchema>
export type ZcodeAttachedReady = { sessionId: string; nativeSessionId: string; session: ZcodeAttachedSession }
export type ZcodeAttachedStopReason = 'detached' | 'unavailable' | 'history-changed'

const DEFAULT_CHANNEL = 'zcode-agent' as const

// ---------------------------------------------------------------------------
// daemon endpoint resolution
// ---------------------------------------------------------------------------

export interface ZcodeDaemonEndpoint {
    url: string
    token: string
    port: number
}

interface DaemonStatus {
    state?: string
    port?: number | null
    host?: string
    version?: string
}

function zcodeRunDir(): string {
    const base = process.env.ZCODE_DATA_BASE_DIR?.trim() || homedir()
    return join(base, '.zcode', 'server', 'run')
}

/**
 * Resolve the daemon WS endpoint from the persisted status + ingress token.
 * Mirrors codex `validateAttachedEndpoint`'s "trust the local daemon" role, but
 * the zcode daemon is a loopback TCP WS face rather than a unix socket.
 */
export async function resolveZcodeDaemonEndpoint(): Promise<ZcodeDaemonEndpoint> {
    const runDir = zcodeRunDir()
    const statusPath = join(runDir, 'status.json')
    const tokenPath = join(runDir, 'ingress-token')

    const [statusRaw, tokenRaw, statusStat, tokenStat] = await Promise.all([
        readFile(statusPath, 'utf8').catch(() => null),
        readFile(tokenPath, 'utf8').catch(() => null),
        stat(statusPath).catch(() => null),
        stat(tokenPath).catch(() => null),
    ])
    if (!statusRaw) throw new Error(`ZCode daemon status.json not found at ${statusPath} (is the daemon running?)`)
    if (!tokenRaw) throw new Error(`ZCode daemon ingress-token not found at ${tokenPath}`)

    const status = JSON.parse(statusRaw) as DaemonStatus
    if (status.state !== 'ready' || !status.port || status.port <= 0) {
        throw new Error(`ZCode Server daemon is not ready for attach (state=${status.state ?? '?'})`)
    }

    // Same-user, non-world/group-writable token file — the loopback WS is only
    // as trusted as the token that guards it (never weaken these checks).
    const uid = process.getuid?.()
    const tokenMode = tokenStat?.mode ?? 0
    if (uid !== undefined && tokenStat && tokenStat.uid !== uid) {
        throw new Error('ZCode daemon ingress-token is not owned by this user')
    }
    if ((tokenMode & 0o077) !== 0) {
        throw new Error('ZCode daemon ingress-token is readable/writable by others')
    }

    const host = status.host && status.host !== '0.0.0.0' ? status.host : '127.0.0.1'
    const token = tokenRaw.trim()
    return { url: `ws://${host}:${status.port}/ws`, token, port: status.port }
}

/** Validate an explicit endpoint/token override (loopback WS + non-empty token). */
export async function validateZcodeAttachEndpoint(options: ZcodeAttachedOptions): Promise<ZcodeDaemonEndpoint> {
    if (options.endpoint && options.token) {
        const url = new URL(options.endpoint)
        if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
            throw new Error('Attach endpoint must be a ws:// or wss:// URL')
        }
        const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
        if (!loopback) throw new Error('Attach requires a loopback daemon endpoint; remote WS is not supported')
        return { url: options.endpoint, token: options.token, port: Number(url.port) || 80 }
    }
    if (options.endpoint || options.token) {
        throw new Error('Attach endpoint and token must be given together (or both resolved from status.json)')
    }
    return resolveZcodeDaemonEndpoint()
}

// ---------------------------------------------------------------------------
// session discovery / requirement
// ---------------------------------------------------------------------------

interface SessionSummary {
    sessionId?: string
    title?: string
    workspace?: { workspacePath?: string }
}

/** Page through the daemon's session list for a workspace. */
export async function loadedSessionIds(
    client: ZCodeDaemonClient,
    workspacePath: string,
    channel: string = DEFAULT_CHANNEL,
): Promise<string[]> {
    const ids: string[] = []
    let cursor: string | undefined
    for (;;) {
        const arg: Record<string, unknown> = { workspacePath, workspaceKey: workspacePath, limit: 100, runtimePolicy: 'existing-only' }
        if (cursor) arg.cursor = cursor
        // The daemon returns the session list directly (an array of session
        // summaries); tolerate a `{ sessions, nextCursor }` wrapper too.
        const raw = (await client.request('listSessions', [arg], channel)) as unknown
        const wrapped = raw as { sessions?: SessionSummary[]; nextCursor?: string } | null
        const rows: SessionSummary[] = Array.isArray(raw)
            ? (raw as SessionSummary[])
            : Array.isArray(wrapped?.sessions)
              ? wrapped!.sessions!
              : []
        for (const row of rows) if (row?.sessionId) ids.push(row.sessionId)
        const next = Array.isArray(raw) ? undefined : wrapped?.nextCursor
        if (!next) break
        if (next === cursor) throw new Error('ZCode daemon repeated a session-list cursor')
        cursor = next
    }
    return ids
}

/**
 * The session must already be active in the external engine. Mirrors codex
 * `requireLoadedThread`: a cold-resume is the owning desktop's job, not the
 * bridge worker's.
 */
export async function requireLoadedSession(
    client: ZCodeDaemonClient,
    sessionId: string,
    workspacePath: string,
    channel: string = DEFAULT_CHANNEL,
): Promise<void> {
    try {
        await client.request(
            'readSession',
            [{ sessionId, view: 'summary', workspacePath, workspaceKey: workspacePath, runtimePolicy: 'existing-only' }],
            channel,
        )
    } catch (err) {
        const msg = err instanceof ZCodeDaemonRpcError ? err.message : (err as Error).message
        if (/not active/i.test(msg)) {
            throw new Error(
                `Session ${sessionId} is not active in the external engine. Open it in the owning desktop first; HAPI will not cold-resume it.`,
            )
        }
        throw err
    }
}

// ---------------------------------------------------------------------------
// attached session facade (method mapping: hapi session/* → daemon ChannelServer)
// ---------------------------------------------------------------------------

export interface SendPromptOptions {
    inputId?: string
    queryId?: string
    model?: string
    attachments?: unknown[]
    runtimePolicy?: 'existing-only' | 'start-if-needed'
}

/**
 * Thin facade over the daemon session surface. Method names are the daemon's
 * ChannelServer names; the hapi zcodeBackend maps its `session/*` JSON-RPC calls
 * onto these (session/send→sendPrompt, session/read→readSession, session/stop→
 * interruptSession, session/subagents→listSessionSubagents, session/usage→
 * getAppUsageStats).
 */
export class ZcodeAttachedSession {
    constructor(
        private readonly client: ZCodeDaemonClient,
        readonly sessionId: string,
        readonly workspacePath: string,
        readonly channel: string = DEFAULT_CHANNEL,
    ) {}

    private base(): Record<string, unknown> {
        return { sessionId: this.sessionId, workspacePath: this.workspacePath, workspaceKey: this.workspacePath }
    }

    /** session/send → sendPrompt. Returns the daemon's send receipt. */
    async sendPrompt(content: string, opts: SendPromptOptions = {}): Promise<unknown> {
        const arg = {
            ...this.base(),
            content,
            inputId: opts.inputId ?? randomUUID(),
            ...(opts.queryId ? { queryId: opts.queryId } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.attachments ? { attachments: opts.attachments } : {}),
            runtimePolicy: opts.runtimePolicy ?? 'existing-only',
        }
        return this.client.request('sendPrompt', [arg], this.channel)
    }

    /** session/read → readSession (summary | messages view). */
    async readSession(view: 'summary' | 'messages' = 'summary', cursor?: string): Promise<unknown> {
        const arg = { ...this.base(), view, ...(cursor ? { cursor } : {}) }
        return this.client.request('readSession', [arg], this.channel)
    }

    /** session/messages → readSessionMessages (paged timeline). */
    async readSessionMessages(cursor?: string, limit = 100): Promise<unknown> {
        const arg = { ...this.base(), ...(cursor ? { cursor } : {}), limit }
        return this.client.request('readSessionMessages', [arg], this.channel)
    }

    /** Live session events (pull). The push path is EventListen(102)/204 — see subscribe(). */
    async readSessionEvents(afterSeq?: number): Promise<unknown> {
        const arg = { ...this.base(), ...(afterSeq !== undefined ? { afterSeq } : {}) }
        return this.client.request('readSessionEvents', [arg], this.channel)
    }

    /** session/subagents → listSessionSubagents. */
    async listSessionSubagents(): Promise<unknown> {
        return this.client.request('listSessionSubagents', [this.base()], this.channel)
    }

    /** session/stop → interruptSession. */
    async interruptSession(): Promise<unknown> {
        return this.client.request('interruptSession', [this.base()], this.channel)
    }

    /** session/usage → getAppUsageStats. */
    async getAppUsageStats(): Promise<unknown> {
        return this.client.request('getAppUsageStats', [this.base()], this.channel)
    }

    /**
     * session/subscribe → EventListen(102). Events stream back as 204 EventFire
     * frames correlated by the subscription id.
     *
     * TODO(截 2): confirm the daemon's external subscribe method name + deliveryKind
     * afterSeq/includeSnapshot shape (zcode-agent has no `subscribeSession`; the
     * push面 is EventListen on the session-events channel).
     */
    subscribe(handler: (data: unknown) => void, opts: { deliveryKind?: string; afterSeq?: number; includeSnapshot?: boolean } = {}) {
        const arg = { ...this.base(), ...(opts.deliveryKind ? { deliveryKind: opts.deliveryKind } : {}), ...(opts.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}), ...(opts.includeSnapshot !== undefined ? { includeSnapshot: opts.includeSnapshot } : {}) }
        return this.client.listen('subscribeSession', [arg], handler, this.channel)
    }
}

// ---------------------------------------------------------------------------
// bridge worker lifecycle
// ---------------------------------------------------------------------------

/**
 * One independent bridge worker. Connects to the daemon, requires the session to
 * be loaded, and hands back a `ZcodeAttachedSession`. Never starts/configures/kills
 * the external engine.
 *
 * TODO(截 2): wire the hapi runtime record + session binding (codex
 * `withThreadOwnership` / `startAttachedControl` / `saveRuntime` / `onReady`
 * runtime) and the ② local-identity host-mismatch bypass once the daemon's
 * app-server resolves local tasks with ownerHostId="local".
 */
export async function runZcodeAttachedRuntime(
    raw: ZcodeAttachedOptions,
    onReady?: (ready: ZcodeAttachedReady) => void,
    signal?: AbortSignal,
): Promise<ZcodeAttachedStopReason> {
    const options = ZcodeAttachedOptionsSchema.parse(raw)
    signal?.throwIfAborted()

    const channel = options.channel ?? DEFAULT_CHANNEL
    const endpoint = await validateZcodeAttachEndpoint(options)
    logger.debug(`[zcode-attach] daemon ${endpoint.url} channel=${channel} session=${options.sessionId}`)

    const client = new ZCodeDaemonClient({ url: endpoint.url, token: endpoint.token, channel })

    const lifecycle: { reason: ZcodeAttachedStopReason } = { reason: 'detached' }
    let stopping = false
    let finish!: () => void
    const stopped = new Promise<ZcodeAttachedStopReason>((resolve) => {
        finish = () => resolve(lifecycle.reason)
    })
    const stop = (next: ZcodeAttachedStopReason = 'detached') => {
        if (next === 'history-changed' || !stopping) lifecycle.reason = next
        stopping = true
        finish()
    }
    const onSignal = () => stop()
    signal?.addEventListener('abort', onSignal, { once: true })
    if (!signal) for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(event, onSignal)

    client.onClose(() => stop('unavailable'))
    client.onError((error) => logger.debug(`[zcode-attach] client error: ${error.message}`))

    let boot: SessionBootstrapResult | undefined
    try {
        await client.connect()
        await client.waitInitialized()

        const session = new ZcodeAttachedSession(client, options.sessionId, options.workspacePath, channel)
        await requireLoadedSession(client, options.sessionId, options.workspacePath, channel)

        // hapi binding (codex withThreadOwnership/saveRuntime analogue, minimal):
        // bootstrap a hapi session whose metadata records the attach identity, so
        // the hub lists it and detach can flip state. Production turn-driving runs
        // through the launcher attach path (HAPI_ZCODE_ATTACH_DAEMON=1), not here.
        // # shortcut: no withThreadOwnership/startAttachedControl/verifyHubBinding —
        //   add when a second attach of the same native session needs exclusion.
        boot = await bootstrapSession({
            flavor: 'zcode',
            startedBy: options.startedBy ?? 'terminal',
            workingDirectory: options.workspacePath,
            reportStarted: false,
            exportSessionEnv: false,
            metadataOverrides: {
                zcodeRuntime: {
                    kind: 'attached',
                    bindingId: randomUUID(),
                    nativeSessionId: options.sessionId,
                    state: 'attached',
                },
                zcodeSessionId: options.sessionId,
            },
        })

        onReady?.({ sessionId: boot.session.sessionId, nativeSessionId: options.sessionId, session })
        logger.debug(`[zcode-attach] attached session ${options.sessionId} → hapi ${boot.session.sessionId}`)
        return await stopped
    } finally {
        // Detach: flip the hapi session's runtime state; queued input stays
        // (deliberately not suspended — mirrors codex).
        if (boot) {
            try {
                await boot.session.updateMetadata((metadata) => metadata.zcodeRuntime
                    ? { ...metadata, zcodeRuntime: { ...metadata.zcodeRuntime, state: 'detached' } }
                    : metadata)
            } catch (err) {
                logger.debug(`[zcode-attach] detach metadata write failed: ${(err as Error).message}`)
            }
        }
        client.disconnect()
    }
}