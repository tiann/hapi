import { logger } from '@/ui/logger'
import type { ZCodeMessage } from './types'
import { ZCodeDaemonClient, ZCodeDaemonRpcError } from './zcodeDaemonClient'

/**
 * The transport surface `ZCodeSdkBackend` consumes. Both the spawn-based
 * `ZCodeTransport` (stdio JSON-RPC) and this daemon adapter satisfy it, so the
 * backend can be handed either via `ZCodeSdkBackendOptions.transport`.
 *
 * `start()` is `void | Promise<void>`: the stdio transport spawns synchronously,
 * the daemon adapter connects asynchronously (the backend's `initialize()` awaits).
 */
export interface ZCodeBackendTransport {
    start(): void | Promise<void>
    request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
    respond(id: string | number, result: unknown): void
    rejectAll(error: Error): void
    kill(): void
    onEvent(handler: (message: ZCodeMessage) => void): void
    onServerRequest(handler: (method: string, params: Record<string, unknown>, id: string) => void): void
    onClose(handler: (code: number | null, signal: string | null) => void): void
    onError(handler: (error: Error) => void): void
}

/**
 * Path-A transport adapter: presents the same public surface as `ZCodeTransport`
 * (the spawn-based `zcode app-server --stdio` JSON-RPC transport) but rides the
 * ZCode runtime **daemon** over WS `/ws` (ChannelServer RPC — see
 * `zcodeDaemonClient.ts`).
 *
 * This lets `zcodeBackend` / `zcodeRemoteLauncher` attach to a SHARED engine
 * (the desktop's live session) instead of spawning their own app-server, which
 * is what closes the dual-process live-broadcast gap: a phone turn sent through
 * the daemon reaches the same session engine the desktop window observes.
 *
 * Method mapping (hapi `session/*` JSON-RPC → daemon ChannelServer on the
 * `zcode-agent` channel):
 *
 *   session/send      → sendPrompt        ({sessionId, content, inputId, …})
 *   session/read      → readSession       ({sessionId, view})
 *   session/messages  → readSessionMessages
 *   session/subscribe → readSessionEvents polling (push面 is EventListen/204,
 *                       but zcode-agent exposes no subscribe event; we tail)
 *   session/stop      → interruptSession
 *   session/resume    → resumeSession
 *   session/subagents → listSessionSubagents
 *   session/usage     → getAppUsageStats
 *
 * Every daemon call needs `workspacePath`/`workspaceKey`, injected here from the
 * attach options. `args` are array-wrapped (ProxyChannel.apply semantics).
 *
 * TODO(截 2 ②): the daemon's app-server resolves local tasks under Source-Server
 * host identity (ownerHostId="remote:server:<id>"), so sendPrompt/readSession on
 * a local session currently surface "Session is not active" until the bridge runs
 * against a local-identity engine. See docs/PATH_A_ZCODE_DAEMON_SOCKET.md §B.
 */

export interface ZcodeDaemonTransportOptions {
    client: ZCodeDaemonClient
    workspacePath: string
    /** Poll interval for the session-event tail (ms). */
    eventPollMs?: number
    runtimePolicy?: 'existing-only' | 'start-if-needed'
}

type DaemonPending = {
    method: string
    resolve: (data: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
}

export class ZcodeDaemonTransport implements ZCodeBackendTransport {
    private readonly options: ZcodeDaemonTransportOptions
    private readonly pollMs: number
    private started = false
    private idCounter = 0
    private terminalError: Error | null = null

    private eventHandler: ((message: ZCodeMessage) => void) | null = null
    private serverRequestHandler: ((method: string, params: Record<string, unknown>, id: string) => void) | null = null
    private closeHandler: ((code: number | null, signal: string | null) => void) | null = null
    private errorHandler: ((error: Error) => void) | null = null

    // Event tail state
    private polling = false
    private pollTimer: ReturnType<typeof setTimeout> | null = null
    private subscribedSessionId: string | null = null
    /** Last tailed session — survives a daemon-restart close so the tail resumes. */
    private tailSessionId: string | null = null
    private lastSeq = 0

    constructor(options: ZcodeDaemonTransportOptions) {
        this.options = options
        this.pollMs = options.eventPollMs ?? 1_000
        // Route the underlying client's frames into our handlers.
        options.client.onEvent((method, _channel, data) => this.handleDaemonEvent(method, data))
        options.client.onClose((code) => this.handleClose(code))
        options.client.onError((error) => this.handleClientError(error))
        // Daemon restarted (SIGSEGV/supervisor) → client auto-reconnects on the
        // new port; clear our terminal error and resume the event tail.
        options.client.onReconnect(() => this.handleReconnect())
    }

    // -------------------------------------------------------------------------
    // lifecycle (mirror ZCodeTransport)
    // -------------------------------------------------------------------------

    /** Connect to the daemon + await its Initialize(200). Idempotent. */
    async start(): Promise<void> {
        if (this.started) {
            logger.warn('[zcode-daemon] start() called twice — ignoring')
            return
        }
        this.started = true
        logger.debug(`[zcode-daemon] attaching to daemon (workspace=${this.options.workspacePath})`)
        await this.options.client.connect()
        await this.options.client.waitInitialized()
        logger.debug('[zcode-daemon] daemon initialized')
    }

    private handleClose(code: number | null): void {
        this.stopPolling()
        this.terminalError = new Error(`ZCode daemon connection closed (code=${code})`)
        for (const p of this.pendingAll()) {
            clearTimeout(p.timer)
            p.reject(this.terminalError)
        }
        this.closeHandler?.(code, null)
    }

    private handleClientError(error: Error): void {
        this.errorHandler?.(error)
    }

    private pendingAll(): DaemonPending[] {
        // The client owns its own pending map; we mirror rejection through its
        // onClose path. Kept here for the close/rejectAll bookkeeping symmetry.
        return []
    }

    rejectAll(error: Error): void {
        this.terminalError = error
    }

    /** Mirror ZCodeTransport.kill() — tear down the event tail + the WS connection. */
    kill(): void {
        this.stopPolling()
        this.terminalError = new Error('ZCode daemon transport killed')
        this.options.client.disconnect()
    }

    private stopPolling(): void {
        this.polling = false
        this.subscribedSessionId = null
        if (this.pollTimer) {
            clearTimeout(this.pollTimer)
            this.pollTimer = null
        }
    }

    // -------------------------------------------------------------------------
    // request (mirror ZCodeTransport.request, with method mapping)
    // -------------------------------------------------------------------------

    request<T>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
        if (this.terminalError) return Promise.reject(this.terminalError)
        // session/subscribe starts the event tail. The daemon's zcode-agent channel
        // exposes no push subscription event, so we tail readSessionEvents(afterSeq)
        // and re-shape batches into `session/event` notifications for the backend.
        if (method === 'session/subscribe') {
            const sid = params.sessionId as string | undefined
            if (sid) this.startEventTail(sid, (params.afterSeq as number) ?? this.lastSeq)
            return Promise.resolve({ subscribed: true, sessionId: sid } as T)
        }
        const mapped = this.mapRequest(method, params)
        const client = this.options.client
        const promise = client.request(mapped.daemonMethod, mapped.args, mapped.channel).then(
            (data) => this.mapResponse(method, data),
        )
        // Timeout wrapper (the client has none of its own).
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`ZCode daemon RPC ${method} timed out after ${timeoutMs}ms`)), timeoutMs)
            promise.then(
                (v) => {
                    clearTimeout(timer)
                    resolve(v as T)
                },
                (e) => {
                    clearTimeout(timer)
                    reject(e)
                },
            )
        })
    }

    private mapRequest(method: string, params: Record<string, unknown>): {
        daemonMethod: string
        channel: string
        args: unknown[]
    } {
        const channel = 'zcode-agent'
        const wp = this.options.workspacePath
        const policy = this.options.runtimePolicy ?? 'existing-only'
        const base = { workspacePath: wp, workspaceKey: wp, runtimePolicy: policy }
        const sid = params.sessionId as string | undefined

        switch (method) {
            case 'session/send':
                return {
                    daemonMethod: 'sendPrompt',
                    channel,
                    args: [{ ...base, sessionId: sid, content: params.content, ...(params.inputId ? { inputId: params.inputId } : {}) }],
                }
            case 'session/read':
                return { daemonMethod: 'readSession', channel, args: [{ ...base, sessionId: sid, view: (params.view as string) ?? 'summary' }] }
            case 'session/messages':
                return { daemonMethod: 'readSessionMessages', channel, args: [{ ...base, sessionId: sid, limit: (params.limit as number) ?? 100 }] }
            case 'session/subagents':
                return { daemonMethod: 'listSessionSubagents', channel, args: [{ ...base, sessionId: sid }] }
            case 'session/usage':
                return { daemonMethod: 'getAppUsageStats', channel, args: [{ ...base, sessionId: sid }] }
            case 'session/stop':
                return { daemonMethod: 'interruptSession', channel, args: [{ ...base, sessionId: sid }] }
            case 'session/resume':
                return { daemonMethod: 'resumeSession', channel, args: [{ ...base, sessionId: sid }] }
            case 'session/subscribe':
                // Subscribe is handled by starting the event tail (see startEventTail);
                // the daemon call itself is a no-op ack so the backend's await resolves.
                return { daemonMethod: 'readSessionEvents', channel, args: [{ ...base, sessionId: sid, afterSeq: this.lastSeq, limit: 1 }] }
            default:
                // Pass-through (usage/stats and any future daemon-native name).
                return { daemonMethod: method, channel, args: [{ ...base, ...params }] }
        }
    }

    private mapResponse(method: string, data: unknown): unknown {
        // sendPrompt/readSession/etc. already return daemon-shaped payloads; the
        // hapi backend consumes them as-is. session/subscribe maps to the tail.
        return data
    }

    // -------------------------------------------------------------------------
    // event tail (session/subscribe → readSessionEvents polling → ZCodeMessage)
    // -------------------------------------------------------------------------

    /** Begin tailing a session's events. Called once the backend subscribes. */
    startEventTail(sessionId: string, afterSeq = 0): void {
        this.subscribedSessionId = sessionId
        this.tailSessionId = sessionId
        this.lastSeq = afterSeq
        if (this.polling) return
        this.polling = true
        void this.pollOnce()
    }

    /** Client auto-reconnected after a daemon restart: un-terminal + resume tail. */
    private handleReconnect(): void {
        this.terminalError = null
        logger.debug('[zcode-daemon] transport reconnected — resuming event tail')
        if (this.tailSessionId && !this.polling) this.startEventTail(this.tailSessionId, this.lastSeq)
    }

    private async pollOnce(): Promise<void> {
        if (!this.polling || !this.subscribedSessionId) return
        const wp = this.options.workspacePath
        try {
            const events = (await this.options.client.request(
                'readSessionEvents',
                [{ workspacePath: wp, workspaceKey: wp, sessionId: this.subscribedSessionId, afterSeq: this.lastSeq, limit: 200, runtimePolicy: this.options.runtimePolicy ?? 'existing-only' }],
                'zcode-agent',
            )) as { events?: Array<{ seq?: number; payload?: unknown }> } | unknown
            const list = (events as { events?: unknown[] })?.events ?? (Array.isArray(events) ? events : [])
            for (const ev of list as Array<{ seq?: number; payload?: unknown }>) {
                if (typeof ev.seq === 'number' && ev.seq > this.lastSeq) this.lastSeq = ev.seq
                // Re-shape into the ZCodeMessage notification the backend expects.
                this.eventHandler?.({ method: 'session/event', params: { payload: ev.payload ?? ev } })
            }
        } catch (err) {
            const msg = err instanceof ZCodeDaemonRpcError ? err.message : (err as Error).message
            logger.debug(`[zcode-daemon] event tail poll error: ${msg}`)
        }
        if (this.polling) this.pollTimer = setTimeout(() => void this.pollOnce(), this.pollMs)
    }

    private handleDaemonEvent(method: string, data: unknown): void {
        // 204 EventFire frames (future EventListen push面) re-shape to session/event.
        if (method === 'subscribeSession' || method === 'session/event') {
            const payload = (data as { payload?: unknown; event?: unknown })?.payload ?? (data as { event?: unknown })?.event ?? data
            this.eventHandler?.({ method: 'session/event', params: { payload } })
        }
    }

    // -------------------------------------------------------------------------
    // handler registration (mirror ZCodeTransport)
    // -------------------------------------------------------------------------

    onEvent(handler: (message: ZCodeMessage) => void): void {
        this.eventHandler = handler
    }
    onServerRequest(handler: (method: string, params: Record<string, unknown>, id: string) => void): void {
        this.serverRequestHandler = handler
    }
    onClose(handler: (code: number | null, signal: string | null) => void): void {
        this.closeHandler = handler
    }
    onError(handler: (error: Error) => void): void {
        this.errorHandler = handler
    }

    /** Respond to a server → client request (permission / runtime preferences). */
    respond(id: string | number, result: unknown): void {
        // TODO(截 2): the daemon ChannelServer's server→client request surface
        // (requestPermission / requestRuntimePreferences) rides a different frame
        // type; wire once the bridge needs interactive permissions over the daemon.
        logger.debug(`[zcode-daemon] respond(${id}) — server→client response not yet bridged`)
        void result
    }
}