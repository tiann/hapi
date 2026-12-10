import { logger } from '@/ui/logger'
import type {
    AgentBackend,
    AgentMessage,
    AgentSessionConfig,
    AgentSessionConfigOptionDescriptor,
    AgentSessionModelDescriptor,
    AgentSessionModelsMetadata,
    PermissionRequest,
    PermissionResponse,
    PromptContent,
} from '@/agent/types'
import { ZCodeTransport, ZCodeRpcError } from '../zcodeTransport'
import { convertZCodeEvent } from '../zcodeEventConverter'
import {
    convertZCodePermissionRequest,
    resolveZCodePermissionResponse,
    type ZCodePermissionContext,
} from '../zcodePermissionConverter'
import type { ZCodeCreateSessionResult, ZCodeMessage, ZCodeModelDescriptor, ZCodeStatePatch } from '../types'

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
    private readonly transport: ZCodeTransport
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

    constructor(options: ZCodeSdkBackendOptions) {
        this.options = options
        this.transport = new ZCodeTransport({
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

        this.transport.start()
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
                for (const message of convertZCodeEvent(payload)) {
                    this.onUpdate?.(message)
                    if (message.type === 'turn_complete') this.turnDone?.resolve()
                }
                return
            }
            case 'computer-use/operation-event': {
                if (params.kind === 'turn-completed') this.turnDone?.resolve()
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

    private cacheConfigSnapshot(patch: ZCodeStatePatch | undefined): void {
        if (!patch) return

        if (patch.model?.available) {
            this.modelProviderIds.clear()
            this.models = {
                availableModels: patch.model.available.map(toModelDescriptor),
                currentModelId: patch.model.current ?? this.models?.currentModelId ?? null,
            }
            for (const m of patch.model.available) {
                const modelId = m.ref?.modelId ?? m.label ?? ''
                if (modelId && m.ref?.providerId) this.modelProviderIds.set(modelId, m.ref.providerId)
            }
        }
        if (patch.mode?.current) this.currentMode = patch.mode.current

        const tl = patch.thoughtLevel as
            | { current?: string; options?: Array<{ value?: string; name?: string }> }
            | undefined
        if (tl && typeof tl === 'object') {
            this.thoughtLevel = {
                id: 'thoughtLevel',
                category: 'thoughtLevel',
                currentValue: tl.current,
                options: (tl.options ?? []).map((o) => ({ value: o.value ?? '', name: o.name })),
            }
        }
    }

    // -------------------------------------------------------------------------
    // AgentBackend
    // -------------------------------------------------------------------------

    async newSession(config: AgentSessionConfig): Promise<string> {
        const res = await this.transport.request<ZCodeCreateSessionResult>('session/create', {
            workspace: { workspacePath: config.cwd, workspaceKey: config.cwd },
        })
        this.currentSessionId = res.session.sessionId
        return this.currentSessionId
    }

    /** Resume an existing ZCode session (not part of the AgentBackend interface). */
    async loadSession(config: AgentSessionConfig & { sessionId: string }): Promise<string> {
        const res = await this.transport.request<ZCodeCreateSessionResult>('session/resume', {
            sessionId: config.sessionId,
        })
        this.currentSessionId = res.session.sessionId
        return this.currentSessionId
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
            await done
        } finally {
            this.turnDone = null
            this.onUpdate = null
        }
    }

    /**
     * Subscribe + send. If the app-server unloaded this session while idle
     * (`-32004 runtimeNotReady`), re-materialize it with `session/resume` and
     * retry once.
     */
    private async subscribeAndSend(sessionId: string, text: string): Promise<void> {
        try {
            await this.sendOnce(sessionId, text)
        } catch (error) {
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

    private async recreateSession(): Promise<string> {
        const cwd = this.options.spawnCwd ?? process.cwd()
        const res = await this.transport.request<ZCodeCreateSessionResult>('session/create', {
            workspace: { workspacePath: cwd, workspaceKey: cwd },
        })
        const newId = res.session.sessionId
        this.currentSessionId = newId
        this.sessionRecreatedHandler?.(newId)
        return newId
    }

    private async sendOnce(sessionId: string, text: string): Promise<void> {
        await this.transport.request('session/subscribe', {
            sessionId,
            deliveryKind: 'web-remote-replayable',
        })
        await this.transport.request('session/send', { sessionId, content: text })
    }

    async cancelPrompt(sessionId: string): Promise<void> {
        await this.transport.request('session/stop', { sessionId })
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

export function createZcodeBackend(options: ZCodeSdkBackendOptions): ZCodeSdkBackend {
    return new ZCodeSdkBackend(options)
}