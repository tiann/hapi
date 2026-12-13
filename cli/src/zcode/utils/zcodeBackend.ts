import { logger } from '@/ui/logger'
import type {
    AgentBackend,
    AgentMessage,
    AgentSessionConfig,
    AgentSessionConfigOptionDescriptor,
    AgentSessionModelDescriptor,
    AgentSessionModelsMetadata,
    McpServerStdio,
    PermissionRequest,
    PermissionResponse,
    PromptContent,
} from '@/agent/types'
import { ZCodeTransport, ZCodeRpcError } from '../zcodeTransport'
import type { ZCodeBackendTransport } from '../zcodeDaemonTransport'
import { convertZCodeEvent } from '../zcodeEventConverter'
import {
    convertZCodePermissionRequest,
    resolveZCodePermissionResponse,
    type ZCodePermissionContext,
} from '../zcodePermissionConverter'
import type {
    ZCodeBackfillMessage,
    ZCodeCompactResult,
    ZCodeCreateSessionResult,
    ZCodeForkResult,
    ZCodeForkTarget,
    ZCodeGoalResult,
    ZCodeGoalTarget,
    ZCodeGoalView,
    ZCodeMessage,
    ZCodeMessageRecord,
    ZCodeMessagesResult,
    ZCodeModelDescriptor,
    ZCodeStatePatch,
    ZCodeSteerDrainedPayload,
    ZCodeSteerQueuedPayload,
    ZCodeSubagentsResult,
    ZCodeUsageResult,
} from '../types'
import { isUserVisibleRecord } from '../backfillConverter'

/** HAPI permission mode → ZCode native mode (`session/setMode`). */
const MODE_MAP: Record<string, string> = {
    default: 'build',
    acceptEdits: 'edit',
    plan: 'plan',
    yolo: 'yolo',
    autoReview: 'guarded',
}

export interface ZCodeSdkBackendOptions {
    command: string
    /** Defaults to `['app-server', '--surface', 'terminal']`. */
    args?: string[]
    env?: Record<string, string>
    spawnCwd?: string
    replyLanguage?: string
    /**
     * Path-A attach: an already-built transport (e.g. `ZcodeDaemonTransport` riding
     * the runtime daemon WS `/ws`). When set, the backend uses it instead of
     * spawning `zcode app-server` over stdio. `command`/`args`/`spawnCwd` are then
     * ignored.
     */
    transport?: ZCodeBackendTransport
}

/**
 * `AgentBackend` implementation speaking the ZCode Protocol over stdio.
 *
 * Responsibilities:
 *  - spawn `zcode app-server` and correlate client → server requests
 *  - answer server → client requests (runtime preferences, reply language,
 *    permission, MCP auth headers, subagent config)
 *  - convert `session/event` payloads to `AgentMessage`s
 *  - cache the `state.updated` config snapshot (models / mode / thought level)
 *  - resolve `prompt()` on turn completion (computer-use `turn-completed` or a
 *    terminal `turn_complete` message)
 */
export class ZCodeSdkBackend implements AgentBackend {
    private readonly transport: ZCodeBackendTransport
    private readonly options: ZCodeSdkBackendOptions
    private permissionHandler: ((request: PermissionRequest) => void) | null = null
    private readonly pendingPermissions = new Map<string, ZCodePermissionContext>()
    private models: AgentSessionModelsMetadata | undefined
    private readonly modelProviderIds = new Map<string, string>()
    private thoughtLevel: AgentSessionConfigOptionDescriptor | undefined
    private currentMode: string | undefined
    private onUpdate: ((msg: AgentMessage) => void) | null = null
    private turnDone: { resolve: () => void } | null = null
    private initialized = false
    /** The live ZCode native session id, kept current across cold-eviction recreation. */
    private currentSessionId: string | null = null
    private sessionRecreatedHandler: ((newSessionId: string) => void) | null = null
    /** True while a turn is running (set on send acceptance, cleared on turn end). */
    private turnActive = false
    /** MCP servers from the last newSession/loadSession, reused by cold-eviction recreation. */
    private lastMcpServers: McpServerStdio[] | undefined
    /**
     * Snapshot of the last `session/resume` response: native title + full
     * message history. Feeds the resume backfill (title sync + recent
     * visible messages). Probe-verified shapes: `session.title`/`titleSource`;
     * records `{info, parts}` with `synthetic`/`visibility`/`semantics.uiVisibility`
     * flags distinguishing runtime injections from user-visible messages.
     */
    private resumeSnapshot: { title?: string; messages: ZCodeMessageRecord[]; eventSeq?: number } | null = null
    /**
     * Hub localId → ZCode messageId boundary index (fork-at-message support).
     * Built by `noteBoundarySend` + `syncTurnBoundaries`: each send notes its
     * batch localIds, and after the turn the newest unindexed `real_user`
     * prompt is mapped to them (message records don't echo inputId — probe).
     */
    private readonly boundaryIndex = new Map<string, string>()
    private readonly indexedMessageIds = new Set<string>()
    private pendingBoundary: { localIds: string[] } | null = null
    private steerEventHandler:
        | ((kind: 'queued' | 'drained', payload: ZCodeSteerQueuedPayload | ZCodeSteerDrainedPayload) => void)
        | null = null
    private titleHandler: ((title: string, source?: string) => void) | null = null
    private turnStartedHandler: ((promptMessageId: string) => void) | null = null

    constructor(options: ZCodeSdkBackendOptions) {
        this.options = options
        this.transport = options.transport ?? new ZCodeTransport({
            command: options.command,
            args: options.args ?? ['app-server', '--surface', 'terminal'],
            cwd: options.spawnCwd ?? process.cwd(),
            env: options.env as NodeJS.ProcessEnv | undefined,
        })
    }

    async initialize(): Promise<void> {
        if (this.initialized) return
        this.initialized = true

        this.transport.onServerRequest((method, params, id) => this.handleServerRequest(method, params, id))
        this.transport.onEvent((msg) => this.handleEvent(msg))
        this.transport.onError((err) => {
            logger.debug('[zcode] transport error:', err)
            this.turnDone?.resolve()
        })
        this.transport.onClose((code, signal) => {
            logger.debug(`[zcode] transport closed (code=${code}, signal=${signal})`)
            this.transport.rejectAll(new Error('ZCode app-server closed'))
            this.turnDone?.resolve()
        })

        await this.transport.start()
    }

    // -------------------------------------------------------------------------
    // Server → client request dispatch
    // -------------------------------------------------------------------------

    private handleServerRequest(method: string, params: Record<string, unknown>, id: string): void {
        switch (method) {
            case 'session/requestRuntimePreferences':
                // Only nativeSearchEnhancementsEnabled is required; the rest have
                // server defaults. Sent at create (runtime-materialization) and
                // first prompt (user-execution).
                this.transport.respond(id, { nativeSearchEnhancementsEnabled: true })
                return

            case 'session/readReplyLanguage':
                this.transport.respond(id, { language: this.options.replyLanguage ?? 'en-US' })
                return

            case 'interaction/requestPermission': {
                const conv = convertZCodePermissionRequest(params, id)
                if (!conv) return
                this.pendingPermissions.set(conv.request.id, conv.context)
                this.permissionHandler?.(conv.request)
                return
            }

            default:
                // interaction/requestOfficialMcpAuthHeaders, subagents/readRuntimeConfig,
                // interaction/requestUserInput (v1), and anything unknown: empty ack.
                this.transport.respond(id, {})
        }
    }

    // -------------------------------------------------------------------------
    // Event dispatch
    // -------------------------------------------------------------------------

    private handleEvent(msg: ZCodeMessage): void {
        const method = 'method' in msg ? msg.method : undefined
        const params = ('params' in msg ? msg.params : undefined) ?? {}
        if (!method) return
        switch (method) {
            case 'session/event': {
                const payload = params.payload as Parameters<typeof convertZCodeEvent>[0] | undefined
                if (!payload) return
                // Envelope family: steer/title events can ride inside
                // session/event payloads (typed `type`) alongside the
                // kind-discriminated conversation stream.
                const envelopeType = typeof payload.type === 'string' ? payload.type : undefined
                if (envelopeType === 'turn.steerQueued' || envelopeType === 'turn.steerDrained') {
                    this.handleSteerEnvelope(
                        envelopeType === 'turn.steerQueued' ? 'queued' : 'drained',
                        payload as ZCodeSteerQueuedPayload & ZCodeSteerDrainedPayload,
                    )
                    return
                }
                if (envelopeType === 'session.titleUpdated') {
                    this.handleTitleEvent(payload)
                    return
                }
                if (envelopeType === 'turn.started') {
                    // The turn's prompt messageId — the mirror pull loop marks
                    // own-turn messages with it (assistant dedupe via
                    // parentMessageId).
                    const promptMessageId = (payload as { messageId?: unknown }).messageId
                    if (typeof promptMessageId === 'string' && promptMessageId) {
                        this.turnStartedHandler?.(promptMessageId)
                    }
                    return
                }
                // Kindless title family (title + previousTitle present).
                if (typeof payload.title === 'string' && payload.title && payload.previousTitle !== undefined) {
                    this.handleTitleEvent(payload)
                    return
                }
                for (const message of convertZCodeEvent(payload)) {
                    this.onUpdate?.(message)
                    if (message.type === 'turn_complete') {
                        this.turnActive = false
                        this.turnDone?.resolve()
                    }
                }
                return
            }
            case 'turn.steerQueued':
            case 'turn.steerDrained': {
                // Top-level steer notifications (protocol event catalog A.4).
                this.handleSteerEnvelope(
                    method === 'turn.steerQueued' ? 'queued' : 'drained',
                    params as ZCodeSteerQueuedPayload & ZCodeSteerDrainedPayload,
                )
                return
            }
            case 'turn.completed':
            case 'turn.failed': {
                this.turnActive = false
                return
            }
            case 'computer-use/operation-event': {
                if (params.kind === 'turn-completed') {
                    this.turnActive = false
                    this.turnDone?.resolve()
                } else if (params.kind === 'turn-started') {
                    // Covers turns this backend didn't start via prompt() —
                    // e.g. the goal control turn started by session/goal set.
                    this.turnActive = true
                }
                return
            }
            case 'state.updated': {
                this.cacheConfigSnapshot(params.patch as ZCodeStatePatch | undefined)
                return
            }
            default:
                // session/lifecycle/changed, process/mcpTelemetry, v4/telemetry/*,
                // startup/* — ignored at the transport level or here.
        }
    }

    private handleSteerEnvelope(
        kind: 'queued' | 'drained',
        payload: ZCodeSteerQueuedPayload & ZCodeSteerDrainedPayload,
    ): void {
        // A steer envelope from another surface means a turn is live even when
        // this backend never sent one (shared session store, desktop/TUI turn).
        if (kind === 'queued') this.turnActive = true
        this.steerEventHandler?.(kind, payload)
    }

    private cacheConfigSnapshot(patch: ZCodeStatePatch | undefined): void {
        if (!patch) return

        if (patch.model?.available) {
            this.modelProviderIds.clear()
            // `state.updated` patches carry `model.current` as a plain modelId
            // string; the resume `settings` snapshot carries it as a
            // {providerId, modelId, options} object — normalize both.
            const rawCurrent: unknown = patch.model.current
            const currentModelId = typeof rawCurrent === 'string'
                ? rawCurrent
                : rawCurrent && typeof rawCurrent === 'object' && typeof (rawCurrent as { modelId?: unknown }).modelId === 'string'
                    ? (rawCurrent as { modelId: string }).modelId
                    : undefined
            this.models = {
                availableModels: patch.model.available.map(toModelDescriptor),
                currentModelId: currentModelId ?? this.models?.currentModelId ?? null,
            }
            for (const m of patch.model.available) {
                const modelId = m.ref?.modelId ?? m.label ?? ''
                if (modelId && m.ref?.providerId) this.modelProviderIds.set(modelId, m.ref.providerId)
            }
        }
        if (patch.mode?.current) this.currentMode = patch.mode.current

        // thoughtLevel: state.updated uses `options` with `name`, the resume
        // settings snapshot uses `available` with `label` — accept both.
        const tl = patch.thoughtLevel as
            | { current?: string; options?: Array<{ value?: string; name?: string; label?: string }>; available?: Array<{ value?: string; name?: string; label?: string }> }
            | undefined
        if (tl && typeof tl === 'object') {
            this.thoughtLevel = {
                id: 'thoughtLevel',
                category: 'thoughtLevel',
                currentValue: tl.current,
                options: (tl.options ?? tl.available ?? []).map((o) => ({ value: o.value ?? '', name: o.name ?? o.label })),
            }
        }
    }

    // -------------------------------------------------------------------------
    // AgentBackend
    // -------------------------------------------------------------------------

    async newSession(config: AgentSessionConfig): Promise<string> {
        this.lastMcpServers = config.mcpServers
        const res = await this.transport.request<ZCodeCreateSessionResult>('session/create', {
            workspace: { workspacePath: config.cwd, workspaceKey: config.cwd },
            // `session/create` accepts mcpServers entries natively (strict zod
            // schema verified by probe: {name, command, args, env[]} — exactly
            // the hapi McpServerStdio shape). This is how the hapi MCP bridge
            // (skills, screenshots, …) reaches a ZCode session.
            ...(config.mcpServers?.length ? { mcpServers: config.mcpServers } : {}),
        })
        this.currentSessionId = res.session.sessionId
        this.resumeSnapshot = null
        return this.currentSessionId
    }

    /** Resume an existing ZCode session (not part of the AgentBackend interface). */
    async loadSession(config: AgentSessionConfig & { sessionId: string }): Promise<string> {
        this.lastMcpServers = config.mcpServers
        const res = await this.transport.request<ZCodeCreateSessionResult>('session/resume', {
            sessionId: config.sessionId,
            ...(config.mcpServers?.length ? { mcpServers: config.mcpServers } : {}),
        })
        this.currentSessionId = res.session.sessionId
        this.resumeSnapshot = {
            title: typeof res.session?.title === 'string' && res.session.title.trim() ? res.session.title : undefined,
            messages: Array.isArray(res.messages) ? (res.messages as ZCodeMessageRecord[]) : [],
            eventSeq: typeof res.runtime?.eventSeq === 'number' ? res.runtime.eventSeq : undefined,
        }
        // `settings` carries the same shape as a `state.updated` patch
        // (mode.current / model.available+current / thoughtLevel) — seed the
        // config cache so the phone model/permission picker shows native
        // reality from resume onward, before any event arrives.
        if (res.settings && typeof res.settings === 'object') {
            this.cacheConfigSnapshot(res.settings as ZCodeStatePatch)
        }
        return this.currentSessionId
    }

    /** Native session title carried by the last resume response, if any. */
    getResumeTitle(): string | undefined {
        return this.resumeSnapshot?.title
    }

    /** Runtime event sequence at resume time (mirror events cursor seed). */
    getResumeEventSeq(): number | undefined {
        return this.resumeSnapshot?.eventSeq
    }

    /**
     * The most recent `count` user-visible messages of the resumed session,
     * text parts joined. Drops runtime injections (`synthetic`, `model-only`
     * visibility, hidden uiVisibility — todo/system reminders) and messages
     * without text (tool-call-only rounds).
     */
    getRecentMessages(count = 5): ZCodeBackfillMessage[] {
        const snap = this.resumeSnapshot
        if (!snap) return []
        const out: ZCodeBackfillMessage[] = []
        for (const record of snap.messages) {
            const info = record.info
            if (!info) continue
            if (info.synthetic === true) continue
            if (info.visibility === 'model-only') continue
            if (info.semantics?.uiVisibility === 'hidden') continue
            if (info.role !== 'user' && info.role !== 'assistant') continue
            const text = (record.parts ?? [])
                .filter((part) => part.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0)
                .map((part) => part.text as string)
                .join('\n\n')
                .trim()
            if (!text) continue
            out.push({
                messageId: typeof info.messageId === 'string' ? info.messageId : `msg_backfill_${out.length}`,
                role: info.role,
                text,
            })
        }
        return out.slice(-Math.max(1, count))
    }

    /**
     * User-visible records from the resume snapshot — the backfill/pull
     * converter input. `count` omitted = the FULL history (the resume
     * response carries everything; probe-verified 2118+ records).
     */
    getResumeRecords(count?: number): ZCodeMessageRecord[] {
        const snap = this.resumeSnapshot
        if (!snap) return []
        const visible = snap.messages.filter(isUserVisibleRecord)
        return count === undefined ? visible : visible.slice(-Math.max(1, count))
    }

    /** Incremental message pull for the mirror loop (forward-only cursor). */
    async pullMessages(sessionId: string, afterMessageId: string | undefined, limit = 100): Promise<ZCodeMessageRecord[]> {
        const res = await this.transport.request<ZCodeMessagesResult>('session/messages', {
            sessionId,
            limit,
            ...(afterMessageId ? { afterMessageId } : {}),
        })
        return res.messages ?? []
    }

    /** Incremental event pull (checkpoints/title/resumed) for the mirror loop. */
    async pullEvents(sessionId: string, afterSeq: number | undefined, limit = 100): Promise<Array<Record<string, unknown>>> {
        const res = await this.transport.request<{ events?: Array<Record<string, unknown>> }>('session/events', {
            sessionId,
            limit,
            ...(afterSeq !== undefined ? { afterSeq } : {}),
        })
        return res.events ?? []
    }

    async prompt(
        sessionId: string,
        content: PromptContent[],
        onUpdate: (msg: AgentMessage) => void,
    ): Promise<void> {
        this.onUpdate = onUpdate

        const text = content
            .map((block) => (block.type === 'text' ? block.text : ''))
            .join('\n')
            .trim()

        const done = new Promise<void>((resolve) => {
            this.turnDone = { resolve }
        })

        try {
            await this.subscribeAndSend(sessionId, text)
            this.turnActive = true
            await done
        } finally {
            this.turnDone = null
            this.onUpdate = null
            this.turnActive = false
        }
    }

    /**
     * Subscribe + send. Two recovery paths:
     *  - `-32010` (a turn is already running — wire-started, goal control, or
     *    another surface): wait the turn out, then retry once.
     *  - `-32004 runtimeNotReady` (idle unload): re-materialize with
     *    `session/resume`; a cold-evicted session reports "Session not
     *    found" and gets recreated in the same workspace.
     */
    private async subscribeAndSend(sessionId: string, text: string): Promise<void> {
        try {
            await this.sendOnce(sessionId, text)
        } catch (error) {
            if (isPromptRunning(error)) {
                logger.debug(`[zcode] Session ${sessionId} has a running turn; waiting it out`)
                // Event-driven idle wait first (turnActive is fed by turn
                // events when THIS process sees them), then a bounded
                // send-retry loop: a cross-process desktop turn may not
                // surface events to a mid-turn subscription, leaving
                // turnActive false while the server still guards -32010.
                await this.waitForIdleTurn()
                const deadline = Date.now() + 300_000
                for (;;) {
                    try {
                        await this.sendOnce(sessionId, text)
                        return
                    } catch (retryError) {
                        if (!isPromptRunning(retryError) || Date.now() >= deadline) throw retryError
                        await new Promise((resolve) => setTimeout(resolve, 3_000))
                    }
                }
            }
            if (!isRuntimeNotReady(error)) throw error
            logger.debug(`[zcode] Session ${sessionId} runtime not ready (idle unload); resuming`)
            try {
                await this.transport.request('session/resume', { sessionId })
            } catch (resumeError) {
                // A cold session (created but never prompted) is evicted and deleted
                // outright after ~15-20 min idle — resume reports "Session not found".
                // Recreate it in the same workspace and carry on with the new id.
                if (!isSessionNotFound(resumeError)) throw resumeError
                logger.debug(`[zcode] Session ${sessionId} was cold-evicted; recreating`)
                sessionId = await this.recreateSession()
            }
            await this.sendOnce(sessionId, text)
        }
    }

    /** Wait out a running turn (event-tracked via turn-started/completed). */
    private async waitForIdleTurn(budgetMs = 300_000): Promise<void> {
        const t0 = Date.now()
        while (this.turnActive && Date.now() - t0 < budgetMs) {
            await new Promise((resolve) => setTimeout(resolve, 1_000))
        }
    }

    private async recreateSession(): Promise<string> {
        const cwd = this.options.spawnCwd ?? process.cwd()
        const res = await this.transport.request<ZCodeCreateSessionResult>('session/create', {
            workspace: { workspacePath: cwd, workspaceKey: cwd },
            ...(this.lastMcpServers?.length ? { mcpServers: this.lastMcpServers } : {}),
        })
        const newId = res.session.sessionId
        this.currentSessionId = newId
        this.sessionRecreatedHandler?.(newId)
        return newId
    }

    /**
     * Subscribe to a session's event stream without sending. Resume backfill
     * uses it so turns started on ANOTHER surface (e.g. the desktop window of
     * an attached session) flow to the hub from attach time, instead of only
     * after the first remote send.
     */
    async subscribeToSession(sessionId: string): Promise<void> {
        await this.transport.request('session/subscribe', {
            sessionId,
            deliveryKind: 'web-remote-replayable',
        })
    }

    private async sendOnce(sessionId: string, text: string): Promise<void> {
        await this.transport.request('session/subscribe', {
            sessionId,
            deliveryKind: 'web-remote-replayable',
        })
        // The batch's first localId rides as inputId (server-side echo/dedup);
        // the boundary index itself is built client-side after the turn.
        const inputId = this.pendingBoundary?.localIds[0]
        await this.transport.request('session/send', {
            sessionId,
            content: text,
            ...(inputId ? { inputId } : {}),
        })
    }

    /**
     * Note the queue localIds carried by the next `prompt()` send, so
     * `syncTurnBoundaries` can map them to the user_prompt message the turn
     * creates once it finishes.
     */
    noteBoundarySend(localIds: string[]): void {
        this.pendingBoundary = localIds.length > 0 ? { localIds: [...localIds] } : null
    }

    /**
     * Map the pending send's localIds to the newest unindexed `real_user`
     * prompt message. Call after a turn completes (best-effort: a failure
     * just leaves those boundaries unmapped, and forks fall back to the
     * latest checkpoint).
     */
    async syncTurnBoundaries(sessionId: string): Promise<void> {
        const pending = this.pendingBoundary
        if (!pending || pending.localIds.length === 0) return
        this.pendingBoundary = null
        try {
            const res = await this.transport.request<ZCodeMessagesResult>('session/messages', {
                sessionId,
                limit: 200,
            })
            // Oldest-first; the turn's prompt is the newest unindexed real_user.
            const candidates = (res.messages ?? [])
                .map((m) => m.info)
                .filter((info) =>
                    info
                    && info.role === 'user'
                    && info.semantics?.origin === 'real_user'
                    && typeof info.messageId === 'string'
                    && !this.indexedMessageIds.has(info.messageId))
            const target = candidates[candidates.length - 1]
            if (!target?.messageId) return
            for (const localId of pending.localIds) this.boundaryIndex.set(localId, target.messageId)
            this.indexedMessageIds.add(target.messageId)
        } catch (error) {
            logger.debug('[zcode] boundary sync failed', error)
        }
    }

    /** The ZCode messageId a hub localId forks at, if the index knows it. */
    findBoundaryMessageId(localId: string): string | null {
        return this.boundaryIndex.get(localId) ?? null
    }

    /**
     * F3: register a mirrored (desktop-origin) user message as its own fork
     * boundary. The mirror emits it with `localId = messageId`, so the web
     * thread's fork/rewind lookup (conversationHistoryPoints[localId]) and the
     * fork RPC (findBoundaryMessageId) resolve without the own-turn
     * noteBoundarySend/syncTurnBoundaries path. Idempotent via indexedMessageIds
     * (backfill re-attaches must not double-register).
     */
    noteMirrorBoundary(messageId: string): void {
        this.boundaryIndex.set(messageId, messageId)
        this.indexedMessageIds.add(messageId)
    }

    async cancelPrompt(sessionId: string): Promise<void> {
        await this.transport.request('session/stop', { sessionId })
    }

    /**
     * Mid-turn steering via `session/send`. ZCode Protocol v1 has no dedicated
     * steer request (the runtime's `steerTurn` is host-IPC-only), so a send
     * during a wire-started turn is rejected `-32010 "A prompt is already
     * running"` (probe-verified). It still succeeds when the active turn was
     * started by another surface sharing the session store (desktop/TUI), and
     * a rejection maps to "stays queued for the next turn" in the launcher.
     */
    async steerTurn(sessionId: string, text: string): Promise<{ steered: boolean; reason?: string }> {
        try {
            await this.transport.request('session/send', { sessionId, content: text })
            return { steered: true }
        } catch (error) {
            if (isPromptRunning(error)) return { steered: false, reason: 'prompt_running' }
            return { steered: false, reason: error instanceof Error ? error.message : String(error) }
        }
    }

    /** Whether a turn is currently running (wire-started or observed via steer envelopes). */
    isTurnActive(): boolean {
        return this.turnActive
    }

    /** Register a callback for `turn.steerQueued` / `turn.steerDrained` envelopes. */
    onSteerEvent(
        handler: ((kind: 'queued' | 'drained', payload: ZCodeSteerQueuedPayload | ZCodeSteerDrainedPayload) => void) | null,
    ): void {
        this.steerEventHandler = handler
    }

    /**
     * Register a callback for native session-title updates (`session.titleUpdated`
     * envelopes and the kindless title family). Probe-verified shape:
     * `{messageID?, previousTitle, source: default|first_input|generated|custom, title}`.
     */
    onTitle(handler: ((title: string, source?: string) => void) | null): void {
        this.titleHandler = handler
    }

    /**
     * Register a callback for `turn.started` envelopes (the turn's prompt
     * messageId). The mirror pull loop uses it to mark own-turn messages.
     */
    onTurnStarted(handler: ((promptMessageId: string) => void) | null): void {
        this.turnStartedHandler = handler
    }

    private handleTitleEvent(payload: Record<string, unknown>): void {
        const title = typeof payload.title === 'string' ? payload.title : null
        if (!title) return
        const source = typeof payload.source === 'string' ? payload.source : undefined
        this.titleHandler?.(title, source)
    }

    /** Cumulative session usage (probe-verified result shape). */
    async getUsage(sessionId: string): Promise<ZCodeUsageResult> {
        return this.transport.request('session/usage', { sessionId })
    }

    /**
     * Live context-window usage from the session projection (session/read).
     * `contextUsed` is stamped by usage events in the live app-server instance
     * (a fresh resume reports 0 — it is not recomputed from the message log),
     * and `contextWindow` is the model's max window (probe-verified: 200000).
     * The turn-summary usage carries no context fields, so the launcher reads
     * the projection at turn end to feed the web context bar.
     */
    async readContextUsage(sessionId: string): Promise<{ contextUsed: number | null; contextWindow: number | null }> {
        try {
            const res = await this.transport.request<{ projection?: { contextUsed?: number; contextWindow?: number } }>(
                'session/read', { sessionId },
            )
            const projection = res?.projection
            return {
                contextUsed: typeof projection?.contextUsed === 'number' ? projection.contextUsed : null,
                contextWindow: typeof projection?.contextWindow === 'number' ? projection.contextWindow : null,
            }
        } catch {
            return { contextUsed: null, contextWindow: null }
        }
    }

    /**
     * Cross-session usage aggregation (sessionStore-backed): totals/turnTotals/
     * toolTotals/models/tools for a range ('1d'|'7d'|'30d'|'90d'|'all') and
     * time zone. The web settings/usage page integration is a follow-up (the
     * UsageQuery agent enum is provider-template based).
     */
    async getUsageStats(range = '30d', timeZone = 'UTC'): Promise<Record<string, unknown>> {
        return this.transport.request('usage/stats', { range, timeZone })
    }

    /** Fork the session from a checkpoint (default: latest). Re-points currentSessionId. */
    async forkSession(sessionId: string, target?: ZCodeForkTarget): Promise<ZCodeForkResult> {
        const res = await this.transport.request<ZCodeForkResult>('session/fork', {
            sessionId,
            target: target ?? { kind: 'latestCheckpoint' },
        })
        if (res.forkedSessionId) this.currentSessionId = res.forkedSessionId
        return res
    }

    /** Compact the session context (runs `/compact [instructions]` natively). */
    async compactSession(sessionId: string, instructions?: string): Promise<ZCodeCompactResult> {
        const trimmed = instructions?.trim()
        return this.transport.request('session/compact', {
            sessionId,
            ...(trimmed ? { instructions: trimmed } : {}),
        })
    }

    /** Live + ended subagent state for a session. */
    async getSubagents(sessionId: string): Promise<ZCodeSubagentsResult> {
        return this.transport.request('session/subagents', { sessionId })
    }

    // -------------------------------------------------------------------------
    // G1: session/goal (probe-verified shapes)
    // -------------------------------------------------------------------------

    private async goalAction(sessionId: string, action: string, objective?: string): Promise<ZCodeGoalResult> {
        return this.transport.request('session/goal', {
            sessionId,
            action,
            ...(objective ? { objective } : {}),
        })
    }

    /**
     * Read the current goal. `show` is -32010-guarded while a turn runs (the
     * goal control turn counts), so a busy session reports `busy: true`
     * instead of throwing.
     */
    async getGoal(sessionId: string): Promise<ZCodeGoalView> {
        try {
            const res = await this.goalAction(sessionId, 'show')
            return {
                target: extractGoalTarget(res),
                response: res.response,
                busy: false,
            }
        } catch (error) {
            if (isPromptRunning(error)) return { target: null, busy: true }
            throw error
        }
    }

    /** Set the goal objective. Starts a control turn (`startedTurn`). */
    async setGoal(sessionId: string, objective: string): Promise<ZCodeGoalResult> {
        const res = await this.goalAction(sessionId, 'set', objective)
        if (res.startedTurn) this.turnActive = true
        return res
    }

    /** Replace the goal objective (same control-turn semantics as set). */
    async replaceGoal(sessionId: string, objective: string): Promise<ZCodeGoalResult> {
        const res = await this.goalAction(sessionId, 'replace', objective)
        if (res.startedTurn) this.turnActive = true
        return res
    }

    async clearGoal(sessionId: string): Promise<ZCodeGoalResult> {
        return this.goalAction(sessionId, 'clear')
    }

    async pauseGoal(sessionId: string): Promise<ZCodeGoalResult> {
        return this.goalAction(sessionId, 'pause')
    }

    async resumeGoal(sessionId: string): Promise<ZCodeGoalResult> {
        return this.goalAction(sessionId, 'resume')
    }

    async respondToPermission(
        _sessionId: string,
        request: PermissionRequest,
        response: PermissionResponse,
    ): Promise<void> {
        const ctx = this.pendingPermissions.get(request.id)
        this.pendingPermissions.delete(request.id)
        if (!ctx) {
            logger.debug(`[zcode] No permission context stored for request ${request.id}`)
            return
        }
        this.transport.respond(ctx.serverReqId, resolveZCodePermissionResponse(response, ctx))
    }

    onPermissionRequest(handler: (request: PermissionRequest) => void): void {
        this.permissionHandler = handler
    }

    async setModel(sessionId: string, modelId: string): Promise<void> {
        const providerId = this.modelProviderIds.get(modelId)
        await this.transport.request('session/setModel', {
            sessionId,
            model: providerId ? { providerId, modelId } : { modelId },
        })
    }

    async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
        if (configId === 'mode') {
            await this.transport.request('session/setMode', {
                sessionId,
                mode: MODE_MAP[value] ?? value,
            })
            return
        }
        await this.transport.request('session/setThoughtLevel', { sessionId, thoughtLevel: value })
    }

    getSessionModelsMetadata(sessionId: string): AgentSessionModelsMetadata | undefined {
        return this.models
    }

    getThoughtLevelConfigOption(sessionId: string): AgentSessionConfigOptionDescriptor | undefined {
        return this.thoughtLevel
    }

    hasLiveRequest(requestId: string): boolean {
        return this.pendingPermissions.has(requestId)
    }

    getCurrentMode(): string | undefined {
        return this.currentMode
    }

    /** The live ZCode native session id (updated after a cold-eviction recreation). */
    getCurrentSessionId(): string | null {
        return this.currentSessionId
    }

    /** Register a callback fired when prompt() recreates a cold-evicted session. */
    onSessionRecreated(handler: (newSessionId: string) => void): void {
        this.sessionRecreatedHandler = handler
    }

    async disconnect(): Promise<void> {
        this.transport.rejectAll(new Error('ZCode backend disconnected'))
        this.transport.kill()
    }
}

function toModelDescriptor(m: ZCodeModelDescriptor): AgentSessionModelDescriptor {
    const modelId = m.ref?.modelId ?? m.label ?? ''
    return {
        modelId,
        name: m.label ?? modelId,
    }
}

/** `-32004` / `runtimeNotReady`: the app-server unloaded this idle session. */
function isRuntimeNotReady(error: unknown): boolean {
    if (error instanceof ZCodeRpcError) {
        if (error.rpcCode === -32004) return true
        const data = error.data as { code?: string } | undefined
        return data?.code === 'runtimeNotReady'
    }
    return false
}

/**
 * The app-server no longer knows this session id — a cold session (created but
 * never prompted) was evicted and deleted, so `session/resume` reports
 * "Session not found". Triggers recreation in `subscribeAndSend`.
 */
function isSessionNotFound(error: unknown): boolean {
    if (error instanceof ZCodeRpcError) {
        const data = error.data as { code?: string } | undefined
        if (data?.code === 'sessionNotFound' || data?.code === 'sessionNotResident') return true
        return /session not found/i.test(error.message ?? '')
    }
    return false
}

/**
 * `-32010` / "A prompt is already running for this session": the wire guard in
 * `session/send` that blocks mid-turn sends (probe-verified). steerTurn maps
 * it to a typed rejection instead of throwing.
 */
function isPromptRunning(error: unknown): boolean {
    if (error instanceof ZCodeRpcError) {
        if (error.rpcCode === -32010) return true
        return /already running/i.test(error.message ?? '')
    }
    return false
}

/** The goal object from a session/goal result (projection.target first). */
export function extractGoalTarget(res: ZCodeGoalResult | undefined | null): ZCodeGoalTarget | null {
    const target = res?.snapshot?.projection?.target ?? res?.snapshot?.session?.target
    return target && typeof target === 'object' ? target : null
}

export function createZcodeBackend(options: ZCodeSdkBackendOptions): ZCodeSdkBackend {
    return new ZCodeSdkBackend(options)
}