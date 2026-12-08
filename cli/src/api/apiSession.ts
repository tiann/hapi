type QueueCancelResult = boolean | 'in-flight' | 'indeterminate' | 'consumed'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { io, type Socket } from 'socket.io-client'
import axios from 'axios'
import type { ZodType } from 'zod'
import { logger } from '@/ui/logger'
import { backoff } from '@/utils/time'
import { apiValidationError } from '@/utils/errorUtils'
import { AsyncLock } from '@/utils/lock'
import type { RawJSONLines } from '@/claude/types'
import { configuration } from '@/configuration'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from "@hapi/protocol"
import type { SessionEndReason } from '@hapi/protocol'
import type { ClientToServerEvents, ServerToClientEvents, TerminalOutputPayload, Update } from '@hapi/protocol'
import {
    AgentTerminalInputPayloadSchema,
    AgentTerminalRefreshPayloadSchema,
    AgentTerminalResizePayloadSchema,
    TerminalClosePayloadSchema,
    TerminalOpenPayloadSchema,
    TerminalResizePayloadSchema,
    TerminalWritePayloadSchema
} from '@hapi/protocol'
import type {
    AgentState,
    MessageContent,
    MessageMeta,
    Metadata,
    SessionCollaborationMode,
    Session,
    SessionModel,
    SessionPermissionMode,
    UserMessage
} from './types'
import { AgentStateSchema, CliMessagesResponseSchema, MetadataSchema, UserMessageSchema } from './types'
import { RpcHandlerManager } from './rpc/RpcHandlerManager'
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers'
import { cleanupUploadDir, preserveUploadDirOnExit } from '../modules/common/handlers/uploads'
import { TerminalManager } from '@/terminal/TerminalManager'
import { applyVersionedAck } from './versionedUpdate'
import { buildHubRequestHeaders, buildSocketIoExtraHeaderOptions } from './hubExtraHeaders'
import {
    HubEntryManager,
    DEFAULT_SOCKET_CONNECT_TIMEOUT_MS,
    HUB_ENTRY_ENV_VAR,
    activeHubEntryFilePath,
    buildHubEntryRotation,
    getSharedHubEntryManager,
    resolveFailoverThreshold,
    type HubEntryChangeReason,
} from './hubEntryManager'
import { extractRawUserTextContent, isExternalUserMessage } from '@/claude/utils/transcriptEntry'

// Transcript entry classification moved to @/claude/utils/transcriptEntry;
// re-exported here so existing importers of the old name keep working.
export { isExternalUserMessage } from '@/claude/utils/transcriptEntry'

// Cap for the runner-side in-memory agent-terminal screen buffer (matches the
// hub's scrollback ring). The tail always holds the latest full-screen redraw.
const AGENT_TERMINAL_LOCAL_BUFFER_BYTES = 256 * 1024
const AGENT_TERMINAL_COALESCE_MS = 20
const AGENT_TERMINAL_MAX_FRAME_BYTES = 32 * 1024
const AGENT_TERMINAL_MAX_PENDING_BYTES = 512 * 1024

/**
 * Dedup filter for messages arriving on the realtime socket and via reconnect
 * backfill.  Keyed by message id (with a bounded LRU) and falls back to the
 * legacy seq cursor for messages that lack an id.
 *
 * Why id-first: scheduled messages keep the seq assigned at insertion time, so
 * a row scheduled for T+1h (seq=10) can be released after a later immediate
 * message (seq=11) has already advanced the cursor.  A pure seq <= cursor
 * filter would silently drop the mature emit.  See HAPI Bot R3 finding #1.
 */
export class IncomingMessageFilter {
    private readonly seenIds = new Set<string>()
    private readonly capacity: number
    private lastSeenSeq: number | null = null

    constructor(capacity = 256) {
        this.capacity = capacity
    }

    cursorSeq(): number | null {
        return this.lastSeenSeq
    }

    /** Keep ID deduplication, but stop skipping sequence numbers reused after rewind. */
    rewindCursor(lastRetainedSeq: number): void {
        if (this.lastSeenSeq !== null) {
            this.lastSeenSeq = Math.min(this.lastSeenSeq, lastRetainedSeq)
        }
    }

    /** Advance the sequence cursor without occupying a dedupe LRU slot. */
    observeSeq(seq: number | null | undefined): void {
        if (typeof seq === 'number') {
            this.lastSeenSeq = Math.max(this.lastSeenSeq ?? 0, seq)
        }
    }

    /** Returns true if this message should be processed; false to drop as a duplicate. */
    accept(message: { id?: string | null; seq?: number | null }): boolean {
        const id = typeof message.id === 'string' && message.id.length > 0 ? message.id : null
        if (id && this.seenIds.has(id)) {
            // Refresh recency: the hub re-emits the same id every 5 s until the
            // CLI acks (releaseMatureScheduledMessages contract).  Without a
            // delete+re-add the entry stays at its first-insert position and can
            // be evicted by a burst of unrelated ids before the ack lands —
            // the next re-emit would then be treated as new and double-deliver.
            this.seenIds.delete(id)
            this.seenIds.add(id)
            return false
        }

        const seq = typeof message.seq === 'number' ? message.seq : null
        if (!id && seq !== null && this.lastSeenSeq !== null && seq <= this.lastSeenSeq) {
            return false
        }

        if (id) {
            this.seenIds.add(id)
            if (this.seenIds.size > this.capacity) {
                // Set iteration is insertion-ordered; with delete+re-add on dedup hit
                // (above) this becomes a true LRU eviction.
                const oldest = this.seenIds.values().next().value
                if (oldest !== undefined) this.seenIds.delete(oldest)
            }
        }
        if (seq !== null) {
            this.lastSeenSeq = Math.max(this.lastSeenSeq ?? 0, seq)
        }
        return true
    }
}

export type ApiSessionClientState = 'pending' | 'materializing' | 'active' | 'closed'

export type PendingSessionSnapshot = {
    metadata: Metadata | null
    agentState: AgentState | null
}

export type ApiSessionClientOptions = {
    materialize?: (snapshot: PendingSessionSnapshot, signal: AbortSignal) => Promise<Session>
    onMaterialized?: (session: Session, snapshot: PendingSessionSnapshot) => void
    hubEntryManager?: HubEntryManager
    activeHubEntryFilePath?: string | null
    watchActiveHubEntryFile?: boolean
}

type PendingOutboundEvent = {
    emit: () => void
    retention: 'lossless' | 'droppable'
}

import { SESSION_KEEP_ALIVE_INTERVAL_MS } from './keepAlive'

export { SESSION_KEEP_ALIVE_INTERVAL_MS }
const MAX_PENDING_DROPPABLE_EVENTS = 256
const MATERIALIZATION_RETRY_MIN_MS = 1_000
const MATERIALIZATION_RETRY_MAX_MS = 30_000
const UPDATE_METADATA_ACK_TIMEOUT_MS = 5_000

function isTransientMaterializationError(error: unknown): boolean {
    if (!axios.isAxiosError(error)) {
        return false
    }
    if (!error.response) {
        return true
    }
    const status = error.response.status
    return status === 408 || status === 425 || status === 429 || status >= 500
}

async function waitForAbortableDelay(
    ms: number,
    signal: AbortSignal,
    interruptSignal?: AbortSignal
): Promise<boolean> {
    if (signal.aborted || interruptSignal?.aborted) {
        return false
    }

    return await new Promise<boolean>((resolve) => {
        let settled = false
        const finish = (completed: boolean) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            signal.removeEventListener('abort', onAbort)
            interruptSignal?.removeEventListener('abort', onAbort)
            resolve(completed)
        }
        const timeout = setTimeout(() => {
            finish(true)
        }, ms)
        const onAbort = () => {
            finish(false)
        }
        signal.addEventListener('abort', onAbort, { once: true })
        interruptSignal?.addEventListener('abort', onAbort, { once: true })
    })
}

function hasSameJsonValue(left: unknown, right: unknown): boolean {
    return JSON.stringify(left) === JSON.stringify(right)
}

export class ApiSessionClient extends EventEmitter {
    private reconnectHandler: ((metadataRefreshed?: boolean) => void) | null = null
    onReconnect(handler: ((metadataRefreshed?: boolean) => void) | null): void { this.reconnectHandler = handler }
    private metadataAppliedHandler: (() => void) | null = null
    /** Runs after every applied metadata snapshot: remote update, update ack, refresh, materialization. */
    onMetadataApplied(handler: (() => void) | null): void { this.metadataAppliedHandler = handler }
    /** When false, socket.io must not keep the CLI immortal after hub archive (#1910). */
    private allowReconnect = true
    /**
     * Latch for hub-archived EXIT (#1911 criterion 6). Bootstrap may apply
     * hub-archived via updateMetadata CAS before flavor runners call
     * registerKillSessionHandler; EventEmitter does not replay past emits, so
     * the handler must read this synchronously at registration.
     */
    hubArchived = false
    private readonly token: string
    readonly sessionId: string
    private metadata: Metadata | null
    private metadataVersion: number
    private agentState: AgentState | null
    private agentStateVersion: number
    private socket: Socket<ServerToClientEvents, ClientToServerEvents>
    private readonly hubEntryManager: HubEntryManager
    private readonly ownsHubEntryManager: boolean
    private hubEntryUnsubscribe: (() => void) | null = null
    private pendingMessages: { message: UserMessage; localId?: string }[] = []
    private pendingHubPromptEchoes: { text: string; localIds: string[] }[] = []
    private pendingMessageCallback: ((message: UserMessage, localId?: string) => void) | null = null
    private cancelQueuedMessageCallback: ((localId: string) => QueueCancelResult | Promise<QueueCancelResult>) | null = null
    private retryQueuedMessageCallback: ((localId: string) => boolean | Promise<boolean>) | null = null
    private static readonly CONSUMED_LOCAL_ID_CAPACITY = 1024
    private static readonly MESSAGES_CONSUMED_ACK_TIMEOUT_MS = 5_000
    /**
     * Bounded LRU of user prompt localIds this CLI already consumed and tried
     * to acknowledge. When a half-open socket drops `messages-consumed`, the
     * hub's later replay matches here: never re-enqueue, and re-emit the ACK.
     */
    private readonly consumedLocalIds = new Map<string, { clearQueuedThinkingGrace?: boolean; steered?: boolean }>()
    /**
     * Unacknowledged `messages-consumed` localIds awaiting hub receipt. Retained
     * on disconnect, ack timeout, or `{ ok: false }` and flushed automatically on reconnect.
     */
    private readonly pendingConsumedAcks = new Map<string, { clearQueuedThinkingGrace?: boolean; steered?: boolean }>()
    private readonly incomingFilter = new IncomingMessageFilter()
    private reconciledRewindOperationId: string | undefined
    // truncateFromLocalId of the Claude rewind intent last seen in metadata.
    private observedClaudeRewindId: string | undefined
    private incomingCursorEpoch = 0
    private pendingRewindBackfill: { operationId: string; epoch: number; afterSeq: number } | null = null
    private rewindBackfillScheduled = false
    private backfillInFlight: Promise<void> | null = null
    private needsBackfill = false
    private hasConnectedOnce = false
    // Replayed on (re)connect: a volatile heartbeat sent while disconnected is dropped (#2053).
    private latestKeepAlive: Omit<Parameters<ClientToServerEvents['session-alive']>[0], 'sid' | 'time'> | null = null
    readonly rpcHandlerManager: RpcHandlerManager
    private readonly terminalManager: TerminalManager
    private agentTerminalResize: ((cols: number, rows: number) => void) | null = null
    // Writes raw keystroke(s) from a web viewer into the agent PTY (interactive
    // TUI navigation). Null until the agent is spawned and after it exits.
    private agentTerminalSendKeys: ((data: string) => void) | null = null
    private lastAgentTerminalSize: { cols: number; rows: number } | null = null
    // The agent PTY emits a high-frequency byte stream (spinners ~10Hz, full
    // redraws). Only forward it to the hub while a viewer is actually subscribed
    // to the agent terminal — otherwise the hub relays it to an empty room and
    // buffers it for no one. Enabled on (re)subscribe, disabled when the last
    // viewer leaves. Default false: chat-only users never open the raw terminal,
    // so nothing is streamed for them.
    private agentTerminalActive = false
    // In-memory chunk ring copy of the recent agent-PTY screen (bounded to
    // 256 KiB), captured regardless of the network gate so a subscribing viewer
    // can be replayed the current screen without O(256 KiB) per-chunk copies.
    private agentTerminalLocalChunks: string[] = []
    private agentTerminalLocalHead = 0
    private agentTerminalLocalLength = 0
    // Coalescing & high-watermark queue for live agent-terminal:output frames.
    private agentTerminalPendingChunks: string[] = []
    private agentTerminalPendingHead = 0
    private agentTerminalPendingBytes = 0
    private agentTerminalFlushTimer: ReturnType<typeof setTimeout> | null = null
    private agentStateLock = new AsyncLock()
    private metadataLock = new AsyncLock()
    private state: ApiSessionClientState
    private readonly materializer?: ApiSessionClientOptions['materialize']
    private readonly onMaterialized?: ApiSessionClientOptions['onMaterialized']
    private materializationTask: Promise<boolean> | null = null
    private materializationAbortController: AbortController | null = null
    private materializationRetryAbortController: AbortController | null = null
    private materializationDrainRequested = false
    private awaitingMaterializedConnection = false
    private metadataChangedDuringAttempt = false
    private agentStateChangedDuringAttempt = false
    private readonly pendingOutboundEvents: PendingOutboundEvent[] = []
    private didWarnPendingQueueFull = false

    constructor(token: string, session: Session, options: ApiSessionClientOptions = {}) {
        super()
        this.token = token
        this.sessionId = session.id
        this.metadata = session.metadata
        this.reconcileCommittedRewindCursor(this.metadata)
        this.metadataVersion = session.metadataVersion
        this.agentState = session.agentState
        this.agentStateVersion = session.agentStateVersion
        this.materializer = options.materialize
        this.onMaterialized = options.onMaterialized
        this.state = this.materializer ? 'pending' : 'active'

        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            logger: (msg, data) => logger.debug(msg, data)
        })

        if (this.metadata?.path) {
            registerCommonHandlers(this.rpcHandlerManager, this.metadata.path)
        }

        if (options.hubEntryManager) {
            this.hubEntryManager = options.hubEntryManager
            this.ownsHubEntryManager = false
        } else {
            const ring = buildHubEntryRotation(configuration.apiUrl, process.env.HAPI_API_FALLBACK_URLS)
            const hasFallbacks = ring.length > 1
            const shared = getSharedHubEntryManager()
            const sharedInitial = ring.length > 0 && shared.getPrimaryBaseUrl() === ring[0]
                ? shared.getActiveBaseUrl()
                : undefined
            const initialActiveUrl = process.env[HUB_ENTRY_ENV_VAR] || sharedInitial
            const stateFilePath = options.activeHubEntryFilePath !== undefined
                ? options.activeHubEntryFilePath
                : (hasFallbacks ? activeHubEntryFilePath() : null)
            const watchStateFile = options.watchActiveHubEntryFile ?? (hasFallbacks && stateFilePath !== null)
            const enablePrimaryProbe = hasFallbacks && !watchStateFile && !process.env[HUB_ENTRY_ENV_VAR]
            this.hubEntryManager = new HubEntryManager({
                primaryUrl: configuration.apiUrl,
                fallbackUrlsEnv: process.env.HAPI_API_FALLBACK_URLS,
                initialActiveUrl,
                failoverAfter: resolveFailoverThreshold(process.env.HAPI_API_FAILOVER_AFTER),
                enablePrimaryProbe,
                stateFilePath,
                persistState: false,
                watchStateFile,
            })
            this.ownsHubEntryManager = true
        }

        this.terminalManager = new TerminalManager({
            sessionId: this.sessionId,
            getSessionPath: () => this.metadata?.path ?? null,
            isSocketConnected: () => this.socket.connected,
            onReady: (payload) => this.socket.emit('terminal:ready', payload),
            onOutput: (payload) => this.socket.emit('terminal:output', payload),
            onExit: (payload) => this.socket.emit('terminal:exit', payload),
            onError: (payload) => this.socket.emit('terminal:error', payload)
        })

        this.hubEntryUnsubscribe = this.hubEntryManager.onChange((nextEntry, reason, previousEntry) => {
            logger.debug(`[API] Session ${this.sessionId} switching hub entry ${previousEntry} -> ${nextEntry} (reason=${reason})`)
            const shared = getSharedHubEntryManager()
            if (shared !== this.hubEntryManager && shared.getPrimaryBaseUrl() === this.hubEntryManager.getPrimaryBaseUrl()) {
                shared.selectEntry(nextEntry, reason)
            }
            this.rebuildSocket(reason)
        })

        this.socket = this.createSocket()

        if (this.state === 'active') {
            this.socket.connect()
        }
    }

    /** The hub entry this session's socket and REST backfill currently target. */
    currentHubEntry(): string {
        return this.hubEntryManager.getActiveBaseUrl()
    }

    /** Synchronize active hub entry from the runner's atomic state file if newer. */
    syncHubEntryFromStateFile(): boolean {
        if (this.state !== 'active') {
            return false
        }
        return this.hubEntryManager.syncFromStateFile()
    }

    private createSocket(): Socket<ServerToClientEvents, ClientToServerEvents> {
        const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io(`${this.hubEntryManager.getActiveBaseUrl()}/cli`, {
            auth: {
                token: this.token,
                clientType: 'session-scoped' as const,
                sessionId: this.sessionId
            },
            path: '/socket.io/',
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            transports: ['websocket'],
            autoConnect: false,
            timeout: DEFAULT_SOCKET_CONNECT_TIMEOUT_MS,
            ...buildSocketIoExtraHeaderOptions()
        })

        socket.on('connect', () => {
            if (this.socket !== socket) return
            logger.debug('Socket connected successfully')
            this.hubEntryManager.recordConnect()
            this.emit('connection-start')
            this.awaitingMaterializedConnection = false
            this.rpcHandlerManager.onSocketConnect(this.socket)
            const aliveTerminalIds = this.terminalManager.onReconnect()
            if (aliveTerminalIds.length > 0) {
                this.socket.emit('terminal:reattach', {
                    sessionId: this.sessionId,
                    terminalIds: aliveTerminalIds
                })
            }
            const isReconnect = this.hasConnectedOnce
            if (isReconnect) {
                this.needsBackfill = true
            }
            // Hub may have archived while we were offline (KillSession miss +
            // no live update-session). On reconnect, reconcile metadata before
            // message backfill so hub-archived can stop reconnect immortality (#1910).
            let metadataRefreshed = false
            const afterMeta = isReconnect
                ? this.refreshMetadata().then((refreshed) => { metadataRefreshed = refreshed })
                : Promise.resolve()
            void afterMeta.finally(() => {
                if (isReconnect && this.observedClaudeRewindId !== undefined) {
                    this.armRewindBackfill(`claude:${this.observedClaudeRewindId}`)
                }
                void this.backfillIfNeeded()
                if (isReconnect) {
                    this.reconnectHandler?.(metadataRefreshed)
                }
                if (this.state === 'active' && this.allowReconnect) this.emit('connected')
            })
            this.hasConnectedOnce = true
            this.flushPendingConsumedAcks()
            this.socket.emit('session-alive', {
                sid: this.sessionId,
                time: Date.now(),
                thinking: false,
                ...this.latestKeepAlive
            })
        })

        socket.on('rpc-request', async (data: { method: string; params: string; callId?: string }, callback: (response: string) => void) => {
            if (this.socket !== socket) return
            callback(await this.rpcHandlerManager.handleRequest(data))
        })

        socket.on('rpc-cancel', (data: { callId?: string }) => {
            if (this.socket !== socket) return
            if (typeof data?.callId === 'string') {
                this.rpcHandlerManager.cancelRequest(data.callId)
            }
        })

        socket.on('disconnect', (reason) => {
            if (this.socket !== socket) return
            logger.debug('[API] Socket disconnected:', reason)
            this.rpcHandlerManager.onSocketDisconnect()
            if (!this.allowReconnect) {
                this.terminalManager.closeAll()
                try {
                    this.socket.io.opts.reconnection = false
                    this.socket.disconnect()
                } catch { /* already tearing down */ }
                return
            }
            // Keep running user Shell PTYs alive across transient disconnects
            // during the grace window so reconnects can reattach without losing state.
            this.terminalManager.onDisconnect()
            if (this.hasConnectedOnce) {
                this.needsBackfill = true
            }
            this.hubEntryManager.recordDisconnect(reason)
        })

        socket.on('connect_error', (error) => {
            if (this.socket !== socket) return
            logger.debug('[API] Socket connection error:', error)
            this.rpcHandlerManager.onSocketDisconnect()
            if (this.allowReconnect && this.state === 'active') {
                this.hubEntryManager.recordConnectError()
            }
        })

        socket.on('error', (payload) => {
            if (this.socket !== socket) return
            logger.debug('[API] Socket error:', payload)
        })

        const handleTerminalEvent = <T extends { sessionId: string }>(
            schema: ZodType<T>,
            handler: (payload: T) => void
        ) => (data: unknown) => {
            if (this.socket !== socket) return
            const parsed = schema.safeParse(data)
            if (!parsed.success) {
                return
            }
            if (parsed.data.sessionId !== this.sessionId) {
                return
            }
            handler(parsed.data)
        }

        socket.on('terminal:open', handleTerminalEvent(TerminalOpenPayloadSchema, (payload) => {
            this.terminalManager.create(payload.terminalId, payload.cols, payload.rows)
        }))

        socket.on('terminal:write', handleTerminalEvent(TerminalWritePayloadSchema, (payload) => {
            this.terminalManager.write(payload.terminalId, payload.data)
        }))

        socket.on('terminal:resize', handleTerminalEvent(TerminalResizePayloadSchema, (payload) => {
            this.terminalManager.resize(payload.terminalId, payload.cols, payload.rows)
        }))

        socket.on('terminal:close', handleTerminalEvent(TerminalClosePayloadSchema, (payload) => {
            this.terminalManager.close(payload.terminalId)
        }))

        // Agent-terminal viewer: resize the agent PTY to the viewer's size, and
        // force a repaint when a viewer (re)subscribes so it sees the live screen
        // instead of a stale/black buffer replay.
        socket.on('agent-terminal:resize', handleTerminalEvent(AgentTerminalResizePayloadSchema, (payload) => {
            this.lastAgentTerminalSize = { cols: payload.cols, rows: payload.rows }
            this.agentTerminalResize?.(payload.cols, payload.rows)
        }))

        // Raw keystroke(s) typed by a viewer → write into the agent PTY. No-op
        // (controls null) before the agent is spawned or after it exits.
        socket.on('agent-terminal:input', handleTerminalEvent(AgentTerminalInputPayloadSchema, (payload) => {
            this.agentTerminalSendKeys?.(payload.data)
        }))

        socket.on('agent-terminal:refresh', handleTerminalEvent(AgentTerminalRefreshPayloadSchema, (payload) => {
            // A viewer is subscribed → start streaming (enable BEFORE replay so
            // the bytes flow), replay the locally-captured current screen (works
            // even for resumed sessions that don't repaint), then nudge a repaint
            // as a belt-and-suspenders for any truncated head sequence.
            this.agentTerminalActive = true
            this.emitAgentTerminalLocalReplay(payload.targetSocketId)
            this.forceAgentTerminalRepaint()
        }))

        socket.on('agent-terminal:idle', handleTerminalEvent(AgentTerminalRefreshPayloadSchema, () => {
            // Last viewer left — stop streaming the PTY to the hub.
            this.agentTerminalActive = false
            this.clearAgentTerminalPendingOutput()
        }))

        socket.on('update', async (data: Update, ack?: (response: { removed: boolean; inFlight?: boolean; indeterminate?: boolean; accepted?: boolean; consumed?: boolean }) => void) => {
            if (this.socket !== socket) return
            try {
                if (!data.body) return

                if (data.body.t === 'new-message') {
                    this.handleIncomingMessage(data.body.message)
                    return
                }

                if (data.body.t === 'retry-queued-message') {
                    // Explicit user retry: release any held in-memory
                    // reservation and bypass the normal message-id dedup.
                    let accepted = true
                    if (data.body.localId) {
                        const cancellation = this.cancelQueuedMessage(data.body.localId)
                        const cancelled = cancellation instanceof Promise ? await cancellation : cancellation
                        accepted = cancelled !== 'in-flight' && cancelled !== 'consumed'
                        if (cancelled === 'indeterminate') {
                            accepted = await this.retryQueuedMessageCallback?.(data.body.localId) === true
                        }
                        if (cancelled === 'consumed') {
                            ack?.({ removed: false, accepted: false, consumed: true })
                            return
                        }
                    }
                    if (accepted) {
                        this.handleIncomingMessage(data.body.message, true)
                    }
                    ack?.({ removed: false, accepted })
                    return
                }

                if (data.body.t === 'cancel-queued-message') {
                    const cancellation = data.body.localId
                        ? this.cancelQueuedMessage(data.body.localId)
                        : false
                    const result = cancellation instanceof Promise ? await cancellation : cancellation
                    // 'in-flight' = the row is inside an async steer: not
                    // removed, but also NOT consumed — the hub must neither
                    // delete it nor stamp invoked_at.
                    ack?.({
                        removed: result === true,
                        inFlight: result === 'in-flight',
                        indeterminate: result === 'indeterminate',
                        consumed: result === 'consumed'
                    })
                    return
                }

                if (data.body.t === 'update-session') {
                    if (data.body.metadata && data.body.metadata.version > this.metadataVersion) {
                        this.applyRemoteMetadata(data.body.metadata.version, data.body.metadata.value)
                    }
                    if (data.body.agentState && data.body.agentState.version > this.agentStateVersion) {
                        const next = data.body.agentState.value
                        if (next == null) {
                            this.agentState = null
                        } else {
                            const parsed = AgentStateSchema.safeParse(next)
                            if (parsed.success) {
                                this.agentState = parsed.data
                            } else {
                                logger.debug('[API] Ignoring invalid agentState update', { version: data.body.agentState.version })
                            }
                        }
                        this.agentStateVersion = data.body.agentState.version
                    }
                    return
                }

                this.emit('message', data.body)
            } catch (error) {
                logger.debug('[SOCKET] [UPDATE] [ERROR] Error handling update', { error })
                // A failed asynchronous native cancellation is not permission
                // for the hub's best-effort path to delete a possibly live row.
                if (data.body?.t === 'cancel-queued-message' || data.body?.t === 'retry-queued-message') {
                    ack?.({ removed: false, accepted: false, indeterminate: true })
                }
            }
        })

        return socket
    }

    /**
     * Smoothly rebuilds the underlying Socket.IO connection against the newly
     * active hub entry while preserving all in-memory session state
     * (`incomingFilter`, `consumedLocalIds`, `pendingConsumedAcks`,
     * `pendingMessages`, PTYs, and metadata/agentState).
     */
    private rebuildSocket(_reason: HubEntryChangeReason): void {
        if (this.state === 'closed' || !this.allowReconnect) {
            return
        }
        const previousSocket = this.socket
        const shouldConnect = this.state === 'active'
        if (shouldConnect) {
            if (this.hasConnectedOnce) {
                this.needsBackfill = true
            }
            this.rpcHandlerManager.onSocketDisconnect()
            this.terminalManager.onDisconnect()
        }
        try {
            if (previousSocket.io?.opts) {
                previousSocket.io.opts.reconnection = false
            }
        } catch { /* minimal mock or mid-teardown */ }
        try {
            previousSocket.removeAllListeners?.()
        } catch { /* minimal mock */ }
        try {
            if (typeof previousSocket.close === 'function') {
                previousSocket.close()
            } else {
                previousSocket.disconnect()
            }
        } catch { /* already closed */ }

        this.socket = this.createSocket()
        if (shouldConnect) {
            this.socket.connect()
        }
    }

    getState(): ApiSessionClientState {
        return this.state
    }

    getMetadata(): Readonly<Metadata> | null {
        return this.metadata
    }

    /** The latest agent state this client holds (stored state right after a resume). */
    getAgentStateSnapshot(): AgentState | null {
        return this.agentState
    }

    isPending(): boolean {
        return this.state === 'pending' || this.state === 'materializing'
    }

    /** Whether hub reads are served live: a null read then is a transient miss, not a waiting socket. */
    isActive(): boolean {
        return this.state === 'active'
    }

    private isClosed(): boolean {
        return this.state === 'closed'
    }

    async materialize(): Promise<boolean> {
        if (this.state === 'active') {
            return true
        }
        if (this.state === 'closed' || !this.materializer || this.materializationDrainRequested) {
            return false
        }
        if (this.materializationTask) {
            return await this.materializationTask
        }

        this.state = 'materializing'
        const abortController = new AbortController()
        this.materializationAbortController = abortController
        this.materializationTask = this.runMaterializationLoop(abortController.signal)
            .finally(() => {
                this.materializationTask = null
                if (this.materializationAbortController === abortController) {
                    this.materializationAbortController = null
                }
            })
        return await this.materializationTask
    }

    private async runMaterializationLoop(signal: AbortSignal): Promise<boolean> {
        let retryDelayMs = MATERIALIZATION_RETRY_MIN_MS
        let finalDrainAttemptStarted = false

        while (!signal.aborted && !this.isClosed()) {
            this.metadataChangedDuringAttempt = false
            this.agentStateChangedDuringAttempt = false
            const snapshot: PendingSessionSnapshot = {
                metadata: this.metadata,
                agentState: this.agentState
            }

            try {
                const materialized = await this.materializer!(snapshot, signal)
                if (signal.aborted || this.isClosed()) {
                    return false
                }

                const latestMetadata = this.metadata
                const latestAgentState = this.agentState
                const shouldSyncMetadata = this.metadataChangedDuringAttempt
                    || !hasSameJsonValue(materialized.metadata, latestMetadata)
                const shouldSyncAgentState = this.agentStateChangedDuringAttempt
                    || !hasSameJsonValue(materialized.agentState, latestAgentState)

                this.metadata = materialized.metadata
                this.reconcileCommittedRewindCursor(this.metadata)
                this.metadataVersion = materialized.metadataVersion
                this.agentState = materialized.agentState
                this.agentStateVersion = materialized.agentStateVersion
                this.state = 'active'
                this.metadataAppliedHandler?.()

                if (shouldSyncMetadata && latestMetadata) {
                    this.updateMetadata(() => latestMetadata)
                }
                if (shouldSyncAgentState && latestAgentState) {
                    this.updateAgentState(() => latestAgentState)
                }

                const pendingEvents = this.pendingOutboundEvents.splice(0)
                this.awaitingMaterializedConnection = pendingEvents.length > 0
                    || this.pendingConsumedAcks.size > 0
                    || shouldSyncMetadata
                    || shouldSyncAgentState
                for (const pendingEvent of pendingEvents) {
                    pendingEvent.emit()
                }
                this.socket.connect()
                try {
                    this.onMaterialized?.(materialized, {
                        metadata: latestMetadata,
                        agentState: latestAgentState
                    })
                } catch (error) {
                    logger.debug(`[API] Post-materialization callback failed for ${this.sessionId}`, error)
                }
                logger.debug(`[API] Materialized pending session ${this.sessionId}`)
                return true
            } catch (error) {
                if (signal.aborted || this.isClosed()) {
                    return false
                }
                if (!isTransientMaterializationError(error)) {
                    this.state = 'pending'
                    logger.warn(`[API] Failed to materialize pending session ${this.sessionId}`, error)
                    return false
                }
                if (this.materializationDrainRequested) {
                    if (finalDrainAttemptStarted) {
                        this.state = 'pending'
                        return false
                    }
                    finalDrainAttemptStarted = true
                    logger.debug(`[API] Retrying materialization once during final drain for ${this.sessionId}`)
                    continue
                }

                logger.debug(
                    `[API] Hub unavailable while materializing ${this.sessionId}; retrying in ${retryDelayMs}ms`,
                    error
                )
                const retryAbortController = new AbortController()
                this.materializationRetryAbortController = retryAbortController
                const completedDelay = await waitForAbortableDelay(
                    retryDelayMs,
                    signal,
                    retryAbortController.signal
                )
                if (this.materializationRetryAbortController === retryAbortController) {
                    this.materializationRetryAbortController = null
                }
                if (!completedDelay) {
                    if (signal.aborted || this.isClosed()) {
                        return false
                    }
                    if (this.materializationDrainRequested && !finalDrainAttemptStarted) {
                        finalDrainAttemptStarted = true
                        logger.debug(`[API] Skipping materialization backoff during final drain for ${this.sessionId}`)
                        continue
                    }
                    this.state = 'pending'
                    return false
                }
                retryDelayMs = Math.min(retryDelayMs * 2, MATERIALIZATION_RETRY_MAX_MS)
            }
        }

        return false
    }

    private emitOrQueue(
        emit: () => void,
        retention: PendingOutboundEvent['retention'] = 'lossless'
    ): void {
        if (this.state === 'active') {
            emit()
            return
        }
        if (this.state === 'closed') {
            return
        }

        if (retention === 'droppable') {
            const droppableCount = this.pendingOutboundEvents.reduce(
                (count, event) => count + (event.retention === 'droppable' ? 1 : 0),
                0
            )
            if (droppableCount >= MAX_PENDING_DROPPABLE_EVENTS) {
                const oldestDroppableIndex = this.pendingOutboundEvents.findIndex(
                    (event) => event.retention === 'droppable'
                )
                if (oldestDroppableIndex >= 0) {
                    this.pendingOutboundEvents.splice(oldestDroppableIndex, 1)
                }
                if (!this.didWarnPendingQueueFull) {
                    this.didWarnPendingQueueFull = true
                    logger.warn(`[API] Pending control event queue full for ${this.sessionId}; dropping oldest control event`)
                }
            }
        }
        this.pendingOutboundEvents.push({ emit, retention })
    }

    onUserMessage(callback: (data: UserMessage, localId?: string) => void): void {
        this.pendingMessageCallback = callback
        while (this.pendingMessages.length > 0) {
            const pending = this.pendingMessages.shift()!
            callback(pending.message, pending.localId)
        }
    }

    onCancelQueuedMessage(callback: (localId: string) => QueueCancelResult | Promise<QueueCancelResult>): void {
        this.cancelQueuedMessageCallback = callback
    }

    onRetryQueuedMessage(callback: (localId: string) => boolean | Promise<boolean>): void {
        this.retryQueuedMessageCallback = callback
    }

    private cancelQueuedMessage(localId: string): QueueCancelResult | Promise<QueueCancelResult> {
        const remaining = this.pendingMessages.filter((pending) => pending.localId !== localId)
        if (remaining.length !== this.pendingMessages.length) {
            this.pendingMessages = remaining
            return true
        }
        return this.cancelQueuedMessageCallback?.(localId) ?? false
    }

    private enqueueUserMessage(message: UserMessage, localId?: string): void {
        if (this.pendingMessageCallback) {
            this.pendingMessageCallback(message, localId)
        } else {
            this.pendingMessages.push({ message, localId })
        }
    }

    /**
     * Record the text Claude will actually see (after attachment/skill//plan
     * formatting). Matching transcript rows then stamp isTranscriptEcho.
     * Call this at the queue boundary, not on raw hub delivery.
     */
    notePendingHubPromptEcho(text: string, localId?: string | readonly string[]): void {
        const normalized = text.trim()
        if (!normalized) return
        const localIds = (Array.isArray(localId) ? localId : localId ? [localId] : [])
            .filter((id) => id.length > 0)
        // Recoverable launch failure restores the original items; a later
        // same-mode prompt can rebatch them under new delivered text. Drop
        // the stale marker that still names those localIds so a later
        // identical local prompt is not stamped isTranscriptEcho.
        if (localIds.length > 0) {
            const replacementIds = new Set(localIds)
            this.pendingHubPromptEchoes = this.pendingHubPromptEchoes.filter(
                (entry) => !entry.localIds.some((id) => replacementIds.has(id))
            )
        } else {
            // SendMessageRequest allows omitting localId. One id-less delivery
            // is in flight at a time; replace the previous nameless marker.
            this.pendingHubPromptEchoes = this.pendingHubPromptEchoes.filter(
                (entry) => entry.localIds.length > 0
            )
        }
        if (this.pendingHubPromptEchoes.some((entry) => entry.text === normalized)) return
        this.pendingHubPromptEchoes.push({ text: normalized, localIds })
        if (this.pendingHubPromptEchoes.length > 32) {
            this.pendingHubPromptEchoes.shift()
        }
    }

    discardPendingHubPromptEcho(localId: string): void {
        const index = this.pendingHubPromptEchoes.findIndex((entry) => entry.localIds.includes(localId))
        if (index < 0) return
        this.pendingHubPromptEchoes.splice(index, 1)
    }

    discardPendingHubPromptEchoText(text: string): void {
        const normalized = text.trim()
        if (!normalized) return
        const index = this.pendingHubPromptEchoes.findIndex((entry) => entry.text === normalized)
        if (index < 0) return
        this.pendingHubPromptEchoes.splice(index, 1)
    }

    private consumePendingHubPromptEcho(text: string): boolean {
        const normalized = text.trim()
        if (!normalized) return false
        const index = this.pendingHubPromptEchoes.findIndex((entry) => entry.text === normalized)
        if (index < 0) return false
        this.pendingHubPromptEchoes.splice(index, 1)
        return true
    }

    private recordConsumedLocalIds(
        localIds: readonly string[],
        options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }
    ): void {
        const saved: { clearQueuedThinkingGrace?: boolean; steered?: boolean } = {}
        if (options?.clearQueuedThinkingGrace) saved.clearQueuedThinkingGrace = true
        if (options?.steered) saved.steered = true
        for (const id of localIds) {
            if (!id) continue
            this.consumedLocalIds.delete(id)
            this.consumedLocalIds.set(id, saved)
            while (this.consumedLocalIds.size > ApiSessionClient.CONSUMED_LOCAL_ID_CAPACITY) {
                const oldest = this.consumedLocalIds.keys().next().value
                if (oldest === undefined) break
                this.consumedLocalIds.delete(oldest)
            }
        }
    }

    private handleIncomingMessage(
        message: { id?: string; seq?: number; localId?: string | null; invokedAt?: number | null; content: unknown },
        force = false
    ): void {
        const userResult = UserMessageSchema.safeParse(message.content)
        if (!userResult.success) {
            const accepted = this.incomingFilter.accept({ id: message.id, seq: message.seq })
            if (!force && !accepted) {
                return
            }
            this.emit('message', message.content)
            return
        }

        const localId = typeof message.localId === 'string' && message.localId.length > 0
            ? message.localId
            : null

        if (!force && localId && this.consumedLocalIds.has(localId)) {
            this.incomingFilter.observeSeq(message.seq)
            if (message.invokedAt == null) {
                const savedOptions = this.consumedLocalIds.get(localId)
                this.emitMessagesConsumed([localId], savedOptions)
            }
            return
        }

        const accepted = this.incomingFilter.accept({ id: message.id, seq: message.seq })
        if (!force && !accepted) {
            return
        }

        // User messages mirrored from a local agent transcript are history,
        // not new remote input. Keep them in the incoming filter above so
        // reconnect backfill still advances and deduplicates correctly.
        if (userResult.data.meta?.sentFrom === 'cli'
            && !(userResult.data.meta.isNativeQueuedMessage === true
                && this.metadata?.capabilities?.concurrentClients === true
                && message.localId)) {
            return
        }

        if (force && localId) {
            this.consumedLocalIds.delete(localId)
        }
        this.enqueueUserMessage(userResult.data, localId ?? undefined)
    }

    private async backfillIfNeeded(): Promise<void> {
        if (!this.needsBackfill) {
            return
        }
        try {
            await this.backfillMessages()
            this.needsBackfill = this.pendingRewindBackfill !== null
        } catch (error) {
            logger.debug('[API] Backfill failed', error)
            this.needsBackfill = true
        }
    }

    private reconcileCommittedRewindCursor(metadata: Metadata | null): void {
        this.reconcileClaudeRewindCursor(metadata?.claudeRewind?.truncateFromLocalId)
        const operation = metadata?.opencodeRewind
        if (operation?.phase !== 'committed') {
            this.scheduleRewindBackfill()
            return
        }
        // A same-process reconnect must see prompts queued while disconnected,
        // even if Hub truncation reused a sequence below the old cursor. Repeated
        // metadata for the committed tombstone must not rewind later deliveries.
        if (operation.operationId !== this.reconciledRewindOperationId) {
            this.reconciledRewindOperationId = operation.operationId
            this.armRewindBackfill(operation.operationId)
        }
        this.scheduleRewindBackfill()
    }

    /**
     * Claude rewind truncates the Hub tail at RPC success while the intent is
     * already in metadata, and the native restart keeps this client (and its
     * cursor). Rescan from zero once the intent is gone (native branch proven,
     * so Hub truncation is certain) and on each reconnect while it is pending.
     */
    private reconcileClaudeRewindCursor(intentId: string | undefined): void {
        const previous = this.observedClaudeRewindId
        this.observedClaudeRewindId = intentId
        if (previous !== undefined && intentId === undefined) {
            this.armRewindBackfill(`claude:${previous}`)
        }
    }

    private armRewindBackfill(operationId: string): void {
        // Invocation order can remove rows below the boundary's insertion
        // seq too. New inputs may reuse those slots, so rescan from zero.
        this.incomingFilter.rewindCursor(0)
        // A newer rewind cannot retire an earlier, still-unscanned prefix.
        const previousFloor = this.pendingRewindBackfill?.afterSeq
        const cursor = this.incomingFilter.cursorSeq()
        const afterSeq = previousFloor === undefined ? cursor : Math.min(previousFloor, cursor ?? previousFloor)
        this.incomingCursorEpoch += 1
        this.pendingRewindBackfill = afterSeq === null ? null : {
            operationId, epoch: this.incomingCursorEpoch, afterSeq
        }
    }

    private scheduleRewindBackfill(): void {
        if (!this.pendingRewindBackfill || this.state !== 'active' || this.rewindBackfillPaused()
            || this.rewindBackfillScheduled) return
        this.needsBackfill = true
        this.rewindBackfillScheduled = true
        queueMicrotask(() => {
            this.rewindBackfillScheduled = false
            if (this.pendingRewindBackfill && this.state === 'active' && !this.rewindBackfillPaused()) {
                void this.backfillIfNeeded()
            }
        })
    }

    private rewindBackfillPaused(): boolean {
        const phase = this.metadata?.opencodeRewind?.phase
        return !this.socket?.connected || phase === 'reserved' || phase === 'prepared' || phase === 'unknown'
    }

    /**
     * Apply a remote metadata snapshot (Socket.IO update-session or reconnect
     * REST reconcile). Advances metadataVersion and emits hub-archived when
     * the hub flipped lifecycle while this CLI was unreachable.
     */
    private applyRemoteMetadata(version: number, value: unknown): void {
        if (version <= this.metadataVersion) return
        const parsed = MetadataSchema.safeParse(value)
        if (!parsed.success) {
            logger.debug('[API] Ignoring invalid metadata update', { version })
            this.metadataVersion = version
            return
        }
        const wasHubArchived = this.metadata?.lifecycleState === 'archived'
            && this.metadata?.archivedBy === 'hub'
        this.metadata = parsed.data
        this.reconcileCommittedRewindCursor(this.metadata)
        this.metadataVersion = version
        // #1910: hub may archive via metadata when KillSession cannot reach
        // this CLI. Stop reconnect immortality and let runners exit instead
        // of sitting as PPID=1 orphans.
        if (!wasHubArchived
            && parsed.data.lifecycleState === 'archived'
            && parsed.data.archivedBy === 'hub') {
            this.noteHubArchived()
        }
        this.metadataAppliedHandler?.()
    }

    private noteHubArchived(): void {
        this.hubArchived = true
        this.allowReconnect = false
        try {
            this.socket.io.opts.reconnection = false
        } catch { /* socket may be mid-teardown */ }
        this.emit('hub-archived')
    }

    /** Refresh Hub-owned metadata before an explicit tool action or after reconnect. */
    async reportOpenCodeRewind(report: import('@hapi/protocol/apiTypes').OpenCodeRewindReport): Promise<import('@hapi/protocol/schemas').OpenCodeRewindOperation> {
        const before = await this.readRewindMetadata()
        if (!before) throw new Error('Cannot reconcile Hub rewind reservation')
        const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
            axios.post(`${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}/opencode-rewind`,
                { report, expectedVersion: before.version }, { headers: buildHubRequestHeaders({ Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }), timeout: 15_000 })
        )
        const { OpenCodeRewindSchema } = await import('@hapi/protocol/schemas')
        const operation = OpenCodeRewindSchema.parse(response.data?.operation)
        if (!await this.readRewindMetadata()) throw new Error('Cannot confirm authoritative rewind state')
        return operation
    }

    async refreshMetadata(): Promise<boolean> {
        try {
            const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
                axios.get(
                    `${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}`,
                    {
                        headers: buildHubRequestHeaders({
                            Authorization: `Bearer ${this.token}`,
                            'Content-Type': 'application/json'
                        }),
                        timeout: 15_000
                    }
                )
            )
            const session = response.data?.session
            if (!session || typeof session.metadataVersion !== 'number') return false
            if (session.metadata !== null && !MetadataSchema.safeParse(session.metadata).success) return false
            if (session.metadataVersion >= this.metadataVersion) {
                this.applyRemoteMetadata(session.metadataVersion, session.metadata)
            }
            this.scheduleRewindBackfill()
            return true
        } catch (error) {
            logger.debug('[API] Session metadata reconcile failed', error)
            return false
        }
    }

    /** Read the exact validated REST snapshot for rewind admission decisions. */
    async readRewindMetadata(): Promise<{ metadata: Metadata; version: number } | null> {
        if (this.state !== 'active') return null
        try {
            const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
                axios.get(`${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}`, {
                    headers: buildHubRequestHeaders({ Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' }),
                    timeout: 15_000
                })
            )
            const session = response.data?.session
            if (this.state !== 'active' || !session || !Number.isSafeInteger(session.metadataVersion) || session.metadataVersion < this.metadataVersion
                || session.metadata === null) return null
            const parsed = MetadataSchema.safeParse(session.metadata)
            if (!parsed.success) return null
            if (session.metadataVersion > this.metadataVersion) this.applyRemoteMetadata(session.metadataVersion, parsed.data)
            return { metadata: parsed.data, version: session.metadataVersion }
        } catch (error) {
            logger.debug('[API] Strict rewind metadata reconcile failed', error)
            return null
        }
    }

    private async backfillMessages(): Promise<void> {
        if (this.backfillInFlight) {
            await this.backfillInFlight
            return
        }

        const startSeq = this.pendingRewindBackfill?.afterSeq ?? this.incomingFilter.cursorSeq()
        if (startSeq === null) {
            logger.debug('[API] Skipping backfill because no last-seen message sequence is available')
            return
        }

        const limit = 200
        let attemptedEpoch = this.incomingCursorEpoch
        const run = async () => {
            let cursor = startSeq
            let cursorEpoch = this.incomingCursorEpoch
            while (true) {
                if (this.pendingRewindBackfill && this.rewindBackfillPaused()) return
                attemptedEpoch = cursorEpoch
                const response = await this.hubEntryManager.executeRestWithFailover((baseUrl) =>
                    axios.get(
                        `${baseUrl}/cli/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                        {
                            params: { afterSeq: cursor, limit },
                            headers: buildHubRequestHeaders({
                                Authorization: `Bearer ${this.token}`,
                                'Content-Type': 'application/json'
                            }),
                            timeout: 15_000
                        }
                    )
                )

                if (this.pendingRewindBackfill && this.rewindBackfillPaused()) return
                if (cursorEpoch !== this.incomingCursorEpoch) {
                    cursor = this.pendingRewindBackfill?.afterSeq ?? this.incomingFilter.cursorSeq() ?? 0
                    cursorEpoch = this.incomingCursorEpoch
                    continue
                }

                const parsed = CliMessagesResponseSchema.safeParse(response.data)
                if (!parsed.success) {
                    throw apiValidationError('Invalid /cli/sessions/:id/messages response', response)
                }

                const messages = parsed.data.messages
                if (messages.length === 0) {
                    break
                }

                let maxSeq = cursor
                for (const message of messages) {
                    if (typeof message.seq === 'number') {
                        if (message.seq > maxSeq) {
                            maxSeq = message.seq
                        }
                    }
                    if (this.pendingRewindBackfill && message.invokedAt != null
                        && UserMessageSchema.safeParse(message.content).success) {
                        // Hub's queued delivery state also includes durable
                        // invocation ACKs. A backward rewind scan can outlive
                        // the bounded ID LRU; never enqueue that input again.
                        this.incomingFilter.accept({ id: message.id, seq: message.seq })
                        continue
                    }
                    this.handleIncomingMessage(message)
                }

                if (this.pendingRewindBackfill && this.rewindBackfillPaused()) return
                if (cursorEpoch !== this.incomingCursorEpoch) {
                    cursor = this.pendingRewindBackfill?.afterSeq ?? this.incomingFilter.cursorSeq() ?? 0
                    cursorEpoch = this.incomingCursorEpoch
                    continue
                }

                // Revisited IDs stay deduplicated, but their scanned positions
                // still count as progress after a rewind reset the cursor.
                if (this.pendingRewindBackfill) this.incomingFilter.accept({ seq: maxSeq })
                const observedSeq = this.incomingFilter.cursorSeq() ?? maxSeq
                // Do not let a live high-seq delivery skip unread pages in the
                // post-rewind prefix. The filter still retains that progress.
                const nextCursor = this.pendingRewindBackfill !== null
                    ? maxSeq
                    : Math.max(maxSeq, observedSeq)
                if (nextCursor <= cursor) {
                    logger.debug('[API] Backfill stopped due to non-advancing cursor', {
                        cursor,
                        maxSeq,
                        observedSeq
                    })
                    if (this.pendingRewindBackfill) throw new Error('Rewind backfill did not advance')
                    break
                }

                cursor = nextCursor
                if (messages.length < limit) {
                    break
                }
            }
            if (this.pendingRewindBackfill?.epoch === cursorEpoch && !this.rewindBackfillPaused()) {
                this.pendingRewindBackfill = null
            }
        }

        this.backfillInFlight = run().finally(() => {
            this.backfillInFlight = null
            // A failed old request must not consume the wake for a newer
            // committed epoch. Retry that new epoch once, not the failed one.
            if (this.pendingRewindBackfill && this.pendingRewindBackfill.epoch !== attemptedEpoch) {
                this.scheduleRewindBackfill()
            }
        })

        await this.backfillInFlight
    }

    sendClaudeSessionMessage(body: RawJSONLines): void {
        let content: MessageContent
        // Preserve transcript time for agent output and genuine local input.
        // Replaying a historical user row must not promote the session as if
        // the user just sent a new prompt. Hub prompt echoes are not input.
        let createdAt: number | undefined

        if (isExternalUserMessage(body)) {
            const text = extractRawUserTextContent(body.message.content) ?? ''
            const isTranscriptEcho = this.consumePendingHubPromptEcho(text)
            if (!isTranscriptEcho && body.timestamp) {
                const parsed = Date.parse(body.timestamp)
                if (Number.isFinite(parsed)) createdAt = parsed
            }
            content = {
                role: 'user',
                content: {
                    type: 'text',
                    text
                },
                meta: {
                    sentFrom: 'cli',
                    ...(isTranscriptEcho ? { isTranscriptEcho: true } : {})
                }
            }
        } else {
            content = {
                role: 'agent',
                content: {
                    type: 'output',
                    data: body
                },
                meta: {
                    sentFrom: 'cli'
                }
            }
            if (body.timestamp) {
                const parsed = Date.parse(body.timestamp)
                if (!Number.isNaN(parsed)) {
                    createdAt = parsed
                }
            }
        }

        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                ...(createdAt !== undefined ? { createdAt } : {})
            })
        })

        if (body.type === 'summary' && 'summary' in body && 'leafUuid' in body) {
            this.updateMetadata((metadata) => ({
                ...metadata,
                summary: {
                    text: body.summary,
                    updatedAt: Date.now()
                }
            }))
        }
    }

    sendUserMessage(text: string, meta?: MessageMeta, localId?: string): void {
        if (!text) {
            return
        }

        const content: MessageContent = {
            role: 'user',
            content: {
                type: 'text',
                text
            },
            meta: {
                sentFrom: 'cli',
                ...(meta ?? {})
            }
        }

        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                localId
            })
        })
        if (localId) this.emitMessagesConsumed([localId])
        this.notifyUserActivity()
    }

    syncNativeQueuedMessage(localId: string, text: string | null): void {
        this.emitOrQueue(() => this.socket.emit('native-queue-message', { sid: this.sessionId, localId, text }))
    }

    notifyUserActivity(): void {
        void this.materialize()
    }

    sendAgentMessage(body: unknown, localId?: string): void {
        const content = {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: body
            },
            meta: {
                sentFrom: 'cli'
            }
        }
        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                localId
            })
        })
        if (localId) this.emitMessagesConsumed([localId])
    }

    sendSessionEvent(event: {
        type: 'switch'
        mode: 'local' | 'remote'
    } | {
        type: 'message'
        message: string
    } | {
        type: 'error'
        message: string
    } | {
        type: 'permission-mode-changed'
        mode: SessionPermissionMode
    } | {
        type: 'ready'
    } | {
        // Emitted on abort so the web composer can restore the aborted prompt.
        // Carries the exact in-flight prompt text the web should restore.
        type: 'abort-restore'
        text: string
    } | {
        // Structured result of Pi's compact RPC: the web chat renders the
        // summary as a dedicated block instead of a small status line.
        type: 'compact-summary'
        summary: string
        tokensBefore?: number
        tokensAfter?: number
        estimatedTokensAfter?: number
    } | {
        type: 'modelError'
        kind: string
        transient: boolean
        rawSnippet: string
        priorAssistantClaimsDone: boolean
    } | {
        type: 'modelErrorBridged'
        kind: string
        auto: boolean
        eventId: string
    }, id?: string, options?: { localId: string }): void {
        const content = {
            role: 'agent',
            content: {
                id: id ?? randomUUID(),
                type: 'event',
                data: event
            }
        }

        this.emitOrQueue(() => {
            this.socket.emit('message', {
                sid: this.sessionId,
                message: content,
                ...(options?.localId ? { localId: options.localId } : {})
            })
        }, event.type === 'message' || event.type === 'error' || event.type === 'compact-summary' ? 'lossless' : 'droppable')
    }

    private get agentTerminalLocalBuffer(): string {
        if (this.agentTerminalLocalLength === 0) return ''
        return this.agentTerminalLocalHead === 0
            ? this.agentTerminalLocalChunks.join('')
            : this.agentTerminalLocalChunks.slice(this.agentTerminalLocalHead).join('')
    }

    private appendAgentTerminalLocalBuffer(data: string): void {
        if (!data) return
        if (data.length >= AGENT_TERMINAL_LOCAL_BUFFER_BYTES) {
            this.agentTerminalLocalChunks = [data.slice(data.length - AGENT_TERMINAL_LOCAL_BUFFER_BYTES)]
            this.agentTerminalLocalHead = 0
            this.agentTerminalLocalLength = AGENT_TERMINAL_LOCAL_BUFFER_BYTES
            return
        }
        this.agentTerminalLocalChunks.push(data)
        this.agentTerminalLocalLength += data.length
        while (
            this.agentTerminalLocalLength > AGENT_TERMINAL_LOCAL_BUFFER_BYTES
            && this.agentTerminalLocalHead < this.agentTerminalLocalChunks.length
        ) {
            const first = this.agentTerminalLocalChunks[this.agentTerminalLocalHead]!
            const excess = this.agentTerminalLocalLength - AGENT_TERMINAL_LOCAL_BUFFER_BYTES
            if (first.length <= excess) {
                this.agentTerminalLocalLength -= first.length
                this.agentTerminalLocalChunks[this.agentTerminalLocalHead] = ''
                this.agentTerminalLocalHead += 1
            } else {
                this.agentTerminalLocalChunks[this.agentTerminalLocalHead] = first.slice(excess)
                this.agentTerminalLocalLength -= excess
                break
            }
        }
        if (
            this.agentTerminalLocalHead > 64
            && this.agentTerminalLocalHead * 2 >= this.agentTerminalLocalChunks.length
        ) {
            this.agentTerminalLocalChunks = this.agentTerminalLocalChunks.slice(this.agentTerminalLocalHead)
            this.agentTerminalLocalHead = 0
        }
    }

    private clearAgentTerminalLocalBuffer(): void {
        this.agentTerminalLocalChunks.length = 0
        this.agentTerminalLocalHead = 0
        this.agentTerminalLocalLength = 0
    }

    private clearAgentTerminalPendingOutput(): void {
        if (this.agentTerminalFlushTimer) {
            clearTimeout(this.agentTerminalFlushTimer)
            this.agentTerminalFlushTimer = null
        }
        this.agentTerminalPendingChunks.length = 0
        this.agentTerminalPendingHead = 0
        this.agentTerminalPendingBytes = 0
    }

    private flushAgentTerminalOutput(): void {
        if (!this.agentTerminalActive || this.agentTerminalPendingBytes === 0) {
            this.clearAgentTerminalPendingOutput()
            return
        }
        if (!this.socket.connected) {
            return
        }
        const parts: string[] = []
        let collected = 0
        while (
            this.agentTerminalPendingHead < this.agentTerminalPendingChunks.length
            && collected < AGENT_TERMINAL_MAX_FRAME_BYTES
        ) {
            const chunk = this.agentTerminalPendingChunks[this.agentTerminalPendingHead]!
            if (!chunk) {
                this.agentTerminalPendingHead += 1
                continue
            }
            const remaining = AGENT_TERMINAL_MAX_FRAME_BYTES - collected
            if (chunk.length <= remaining) {
                parts.push(chunk)
                collected += chunk.length
                this.agentTerminalPendingBytes -= chunk.length
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = ''
                this.agentTerminalPendingHead += 1
            } else {
                parts.push(chunk.slice(0, remaining))
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = chunk.slice(remaining)
                collected += remaining
                this.agentTerminalPendingBytes -= remaining
                break
            }
        }
        if (this.agentTerminalPendingHead >= this.agentTerminalPendingChunks.length) {
            this.agentTerminalPendingChunks.length = 0
            this.agentTerminalPendingHead = 0
            this.agentTerminalPendingBytes = 0
        } else if (
            this.agentTerminalPendingHead > 64
            && this.agentTerminalPendingHead * 2 >= this.agentTerminalPendingChunks.length
        ) {
            this.agentTerminalPendingChunks = this.agentTerminalPendingChunks.slice(this.agentTerminalPendingHead)
            this.agentTerminalPendingHead = 0
        }
        if (parts.length > 0) {
            const payload: TerminalOutputPayload = {
                sessionId: this.sessionId,
                terminalId: 'agent',
                data: parts.length === 1 ? parts[0]! : parts.join('')
            }
            this.socket.emit('agent-terminal:output', payload)
        }
        if (this.agentTerminalPendingBytes > 0) {
            this.scheduleAgentTerminalFlush()
        }
    }

    private scheduleAgentTerminalFlush(): void {
        if (this.agentTerminalFlushTimer) return
        this.agentTerminalFlushTimer = setTimeout(() => {
            this.agentTerminalFlushTimer = null
            this.flushAgentTerminalOutput()
        }, AGENT_TERMINAL_COALESCE_MS)
        this.agentTerminalFlushTimer.unref?.()
    }

    emitAgentTerminalOutput(data: string): void {
        if (!data) return
        // Always capture the screen locally (in-memory, no network) so a late
        // subscriber can be replayed the CURRENT screen without depending on a
        // TUI repaint — resumed (`--resume`) sessions don't reliably redraw on
        // SIGWINCH, which is what caused the reopen black screen.
        this.appendAgentTerminalLocalBuffer(data)
        // Gate only the NETWORK forward: with no viewer the hub would relay this
        // high-frequency byte stream (spinners ~10Hz) to an empty room. On
        // subscribe, 'agent-terminal:refresh' flips this on and replays the local
        // buffer (see the handler), so nothing is lost.
        if (!this.agentTerminalActive) return
        this.agentTerminalPendingChunks.push(data)
        this.agentTerminalPendingBytes += data.length
        // High-watermark flow control: drop oldest queued output above 512 KiB
        // so flooding PTY output cannot starve `/cli` heartbeats or RPCs.
        while (
            this.agentTerminalPendingBytes > AGENT_TERMINAL_MAX_PENDING_BYTES
            && this.agentTerminalPendingHead < this.agentTerminalPendingChunks.length
        ) {
            const first = this.agentTerminalPendingChunks[this.agentTerminalPendingHead]!
            const excess = this.agentTerminalPendingBytes - AGENT_TERMINAL_MAX_PENDING_BYTES
            if (first.length <= excess) {
                this.agentTerminalPendingBytes -= first.length
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = ''
                this.agentTerminalPendingHead += 1
            } else {
                this.agentTerminalPendingChunks[this.agentTerminalPendingHead] = first.slice(excess)
                this.agentTerminalPendingBytes -= excess
                break
            }
        }
        if (
            this.agentTerminalPendingHead > 64
            && this.agentTerminalPendingHead * 2 >= this.agentTerminalPendingChunks.length
        ) {
            this.agentTerminalPendingChunks = this.agentTerminalPendingChunks.slice(this.agentTerminalPendingHead)
            this.agentTerminalPendingHead = 0
        }
        this.scheduleAgentTerminalFlush()
    }

    private emitAgentTerminalLocalReplay(targetSocketId?: string): void {
        const snapshot = this.agentTerminalLocalBuffer
        if (!snapshot) return
        this.socket.emit('agent-terminal:output', {
            sessionId: this.sessionId,
            terminalId: 'agent',
            data: snapshot,
            ...(targetSocketId ? { targetSocketId } : {})
        })
    }

    /**
     * Tell the hub to drop its scrollback buffer for this session. Called when a
     * fresh agent PTY spawns (e.g. after archive→restart) so a re-subscribing
     * viewer replays only the NEW session's screen, not a stale mix of the old
     * one's output and its alt-screen-exit.
     */
    resetAgentTerminal(): void {
        // New PTY → drop the previous screen from both the hub buffer and our
        // local copy so neither replays stale output.
        this.clearAgentTerminalLocalBuffer()
        this.clearAgentTerminalPendingOutput()
        this.socket.emit('agent-terminal:reset', { sessionId: this.sessionId })
    }

    /**
     * Register (or clear) the live agent-PTY controls. The PTY launcher calls
     * this once the agent is spawned so the agent-terminal viewer can resize /
     * repaint it. Passing null (on exit) makes the controls no-ops.
     */
    setAgentTerminalControls(controls: { resize: (cols: number, rows: number) => void; sendKeys: (data: string) => void } | null): void {
        this.agentTerminalResize = controls?.resize ?? null
        this.agentTerminalSendKeys = controls?.sendKeys ?? null
    }

    // Force the agent TUI to repaint its current screen. A plain same-size resize
    // is a no-op (the kernel only sends SIGWINCH on an actual size change), so we
    // nudge one row smaller then back — a single transient frame, imperceptible —
    // which guarantees the TUI redraws the full current screen for a freshly
    // (re)subscribed viewer.
    private forceAgentTerminalRepaint(): void {
        const resize = this.agentTerminalResize
        if (!resize) return
        const initial = this.lastAgentTerminalSize ?? { cols: 80, rows: 24 }
        resize(initial.cols, Math.max(1, initial.rows - 1))
        // Restore to the LATEST known size (a concurrent viewer resize may have
        // updated it in the meantime) so the nudge never shrinks the final view.
        setTimeout(() => {
            const r = this.agentTerminalResize
            if (!r) return
            const cur = this.lastAgentTerminalSize ?? initial
            r(cur.cols, cur.rows)
        }, 30)
    }

    keepAlive(
        thinking: boolean,
        mode: 'local' | 'remote' | undefined,
        runtime?: {
            permissionMode?: SessionPermissionMode
            model?: SessionModel
            modelReasoningEffort?: string | null
            effort?: string | null
            serviceTier?: string | null
            collaborationMode?: SessionCollaborationMode
            copilotAgentMode?: import('@hapi/protocol').CopilotAgentMode
        }
    ): void {
        this.latestKeepAlive = { thinking, mode, ...(runtime ?? {}) }
        if (this.state !== 'active' || !this.socket.connected) {
            return
        }
        this.socket.volatile.emit('session-alive', {
            sid: this.sessionId,
            time: Date.now(),
            ...this.latestKeepAlive
        })
    }

    /** Hub waits for this before mergeSessions on Cursor ACP reopen (tiann/hapi#939). */
    emitSessionReady(): void {
        this.emitOrQueue(() => {
            this.socket.emit('session-ready', {
                sid: this.sessionId,
                time: Date.now()
            })
        }, 'droppable')
    }

    private enqueuePendingConsumedAcks(
        localIds: readonly string[],
        options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }
    ): void {
        for (const id of localIds) {
            if (!id) continue
            const existing = this.pendingConsumedAcks.get(id)
            const merged: { clearQueuedThinkingGrace?: boolean; steered?: boolean } = {}
            if (existing?.clearQueuedThinkingGrace || options?.clearQueuedThinkingGrace) {
                merged.clearQueuedThinkingGrace = true
            }
            if (existing?.steered || options?.steered) {
                merged.steered = true
            }
            this.pendingConsumedAcks.delete(id)
            this.pendingConsumedAcks.set(id, merged)
            while (this.pendingConsumedAcks.size > ApiSessionClient.CONSUMED_LOCAL_ID_CAPACITY) {
                const oldest = this.pendingConsumedAcks.keys().next().value
                if (oldest === undefined) break
                this.pendingConsumedAcks.delete(oldest)
            }
        }
    }

    private async sendMessagesConsumedWithAck(
        localIds: string[],
        options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }
    ): Promise<void> {
        if (localIds.length === 0 || this.state !== 'active' || !this.socket.connected) {
            return
        }
        // `clearQueuedThinkingGrace` is an opt-in signal for the hub to drop
        // the 15s queued-thinking grace immediately. Only synchronous handlers
        // that will never call `onThinkingChange(true)` (slash commands handled
        // inside `onUserMessage`) should set it — normal queue drains still
        // need the grace so the spinner doesn't flicker between drain and
        // backend.prompt start.
        const payload: {
            sid: string
            localIds: string[]
            clearQueuedThinkingGrace?: boolean
            steered?: boolean
        } = {
            sid: this.sessionId,
            localIds
        }
        if (options?.clearQueuedThinkingGrace) {
            payload.clearQueuedThinkingGrace = true
        }
        if (options?.steered) {
            payload.steered = true
        }
        try {
            const response = await this.socket
                .timeout(ApiSessionClient.MESSAGES_CONSUMED_ACK_TIMEOUT_MS)
                .emitWithAck('messages-consumed', payload) as { ok?: boolean } | undefined
            if (response && response.ok === false) {
                logger.debug('[API] Hub rejected messages-consumed ack; keeping pending for retry', {
                    sid: this.sessionId,
                    count: localIds.length
                })
                return
            }
            for (const id of localIds) {
                this.pendingConsumedAcks.delete(id)
            }
        } catch (error) {
            // Timeout, disconnect, or legacy hub without ack support: never crash;
            // keep localIds pending so reconnect flushes them cleanly.
            logger.debug('[API] Failed to confirm messages-consumed ack; keeping pending for retry', error)
        }
    }

    private flushPendingConsumedAcks(): void {
        if (this.pendingConsumedAcks.size === 0 || this.state !== 'active' || !this.socket.connected) {
            return
        }
        const groups = new Map<string, { localIds: string[]; options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean } }>()
        for (const [localId, opts] of this.pendingConsumedAcks) {
            const key = `${opts.clearQueuedThinkingGrace ? 1 : 0}:${opts.steered ? 1 : 0}`
            let group = groups.get(key)
            if (!group) {
                const options = (opts.clearQueuedThinkingGrace || opts.steered) ? { ...opts } : undefined
                group = { localIds: [], options }
                groups.set(key, group)
            }
            group.localIds.push(localId)
        }
        for (const group of groups.values()) {
            void this.sendMessagesConsumedWithAck(group.localIds, group.options)
        }
    }

    emitMessagesConsumed(localIds: string[], options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }): void {
        const normalized = Array.from(new Set(localIds.filter((id) => Boolean(id))))
        if (normalized.length === 0) return
        this.recordConsumedLocalIds(normalized, options)
        if (this.state === 'closed') return
        this.enqueuePendingConsumedAcks(normalized, options)
        if (this.state === 'active' && this.socket.connected) {
            void this.sendMessagesConsumedWithAck(normalized, options)
        }
    }

    /** Persist the durable pre-dispatch/restore state with a hub ACK. */
    async setSteerDeliveryState(localIds: string[], state: 'queued' | 'dispatching'): Promise<boolean> {
        if (localIds.length === 0 || this.state !== 'active') return false
        try {
            const response = await this.socket.timeout(5_000).emitWithAck('messages-steer-state', {
                sid: this.sessionId,
                localIds,
                state
            })
            return response?.ok === true
        } catch (error) {
            logger.debug('[API] Failed to persist steer delivery state', error)
            return false
        }
    }

    /** Persist a steer whose transport completed ambiguously; no consumed ACK. */
    emitSteerIndeterminate(localIds: string[]): void {
        if (localIds.length === 0) return
        this.emitOrQueue(() => this.socket.emit('messages-indeterminate', {
            sid: this.sessionId,
            localIds
        }))
    }

    sendSessionDeath(reason?: SessionEndReason, options?: { preserveUploads?: boolean }): void {
        if (this.state === 'active') {
            if (options?.preserveUploads) preserveUploadDirOnExit(this.sessionId)
            else void cleanupUploadDir(this.sessionId)
        }
        this.emitOrQueue(() => {
            this.socket.emit('session-end', { sid: this.sessionId, time: Date.now(), reason })
        })
    }

    /**
     * Stamp metadata.waiting for externally blocked work (#2020 / #2616).
     * Prefer MCP `session_waiting` action=set from agent turns; this helper
     * is the same versioned update-metadata path for launchers/scripts.
     */
    setWaiting(reason?: string, options?: { signal?: AbortSignal }): void {
        const trimmed = reason?.trim()
        this.updateMetadata((metadata) => ({
            ...metadata,
            waiting: {
                since: Date.now(),
                ...(trimmed ? { reason: trimmed } : {}),
            },
        }), options)
    }

    /** Clear metadata.waiting when an external wait ends or is cancelled. */
    clearWaiting(options?: { signal?: AbortSignal }): void {
        this.updateMetadata((metadata) => ({ ...metadata, waiting: null }), options)
    }

    updateMetadata(handler: (metadata: Metadata) => Metadata, options?: { signal?: AbortSignal }): void {
        const signal = options?.signal
        if (signal?.aborted) return
        if (this.state !== 'active') {
            if (this.state === 'closed') return
            const current = this.metadata ?? ({} as Metadata)
            this.metadata = handler(current)
            if (this.state === 'materializing') {
                this.metadataChangedDuringAttempt = true
            }
            return
        }
        this.metadataLock.inLock(async () => {
            await backoff(async () => {
                if (signal?.aborted || this.isClosed()) return
                // #1911 M1 criterion 6: hub-archived → EXIT (same as applyRemoteMetadata).
                if (this.metadata?.lifecycleState === 'archived' && this.metadata.archivedBy === 'hub') {
                    this.noteHubArchived()
                    logger.debug('[API] Skipping metadata update; session hub-archived')
                    return
                }

                const current = this.metadata ?? ({} as Metadata)
                const updated = handler(current)
                if (!this.socket.connected) {
                    throw new Error('Socket not connected')
                }

                let answer: unknown
                try {
                    answer = await this.socket.timeout(UPDATE_METADATA_ACK_TIMEOUT_MS).emitWithAck('update-metadata', {
                        sid: this.sessionId,
                        expectedVersion: this.metadataVersion,
                        metadata: updated
                    })
                } catch (error) {
                    if (signal?.aborted || this.isClosed()) return
                    throw error
                }
                if (signal?.aborted || this.isClosed()) return

                try {
                    applyVersionedAck(answer, {
                        valueKey: 'metadata',
                        parseValue: (value) => {
                            const parsed = MetadataSchema.safeParse(value)
                            return parsed.success ? parsed.data : null
                        },
                        applyValue: (value) => {
                            // Route success+preserve (and mismatch) through the same
                            // hub-archived detector as applyRemoteMetadata so the CLI
                            // exits rather than booting against an archived row.
                            const wasHubArchived = this.metadata?.lifecycleState === 'archived'
                                && this.metadata?.archivedBy === 'hub'
                            this.metadata = value
                            this.reconcileCommittedRewindCursor(this.metadata)
                            if (
                                !wasHubArchived
                                && value?.lifecycleState === 'archived'
                                && value?.archivedBy === 'hub'
                            ) {
                                this.noteHubArchived()
                            }
                        },
                        applyVersion: (version) => {
                            this.metadataVersion = version
                        },
                        logInvalidValue: (context, version) => {
                            const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                            logger.debug(`[API] Ignoring invalid metadata value from ${suffix}`, { version })
                        },
                        invalidResponseMessage: 'Invalid update-metadata response',
                        errorMessage: 'Metadata update failed',
                        versionMismatchMessage: 'Metadata version mismatch'
                    })
                } catch (error) {
                    // True version races still throw; if hub archived mid-flight,
                    // applied metadata is archived — exit, do not spin.
                    if (this.metadata?.lifecycleState === 'archived' && this.metadata.archivedBy === 'hub') {
                        this.noteHubArchived()
                        return
                    }
                    throw error
                }

                // Success+preserve terminates backoff without throw; ensure EXIT
                // if ack applied hub-archived (detector above already fired).
                if (this.metadata?.lifecycleState === 'archived' && this.metadata.archivedBy === 'hub') {
                    this.noteHubArchived()
                    return
                }
                this.metadataAppliedHandler?.()
            })
        })
    }

    updateAgentState(handler: (state: AgentState) => AgentState): void {
        if (this.state !== 'active') {
            if (this.state === 'closed') return
            const current = this.agentState ?? ({} as AgentState)
            this.agentState = handler(current)
            if (this.state === 'materializing') {
                this.agentStateChangedDuringAttempt = true
            }
            return
        }
        this.agentStateLock.inLock(async () => {
            await backoff(async () => {
                const current = this.agentState ?? ({} as AgentState)
                const updated = handler(current)

                const answer = await this.socket.emitWithAck('update-state', {
                    sid: this.sessionId,
                    expectedVersion: this.agentStateVersion,
                    agentState: updated
                }) as unknown

                applyVersionedAck(answer, {
                    valueKey: 'agentState',
                    parseValue: (value) => {
                        const parsed = AgentStateSchema.safeParse(value)
                        return parsed.success ? parsed.data : null
                    },
                    applyValue: (value) => {
                        this.agentState = value
                    },
                    applyVersion: (version) => {
                        this.agentStateVersion = version
                    },
                    logInvalidValue: (context, version) => {
                        const suffix = context === 'success' ? 'ack' : 'version-mismatch ack'
                        logger.debug(`[API] Ignoring invalid agentState value from ${suffix}`, { version })
                    },
                    invalidResponseMessage: 'Invalid update-state response',
                    errorMessage: 'Agent state update failed',
                    versionMismatchMessage: 'Agent state version mismatch'
                })
            })
        })
    }

    private async drainLock(lock: AsyncLock, timeoutMs: number): Promise<boolean> {
        if (timeoutMs <= 0) {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            let settled = false
            let timeout: ReturnType<typeof setTimeout> | null = null

            const finish = (value: boolean) => {
                if (settled) return
                settled = true
                if (timeout) {
                    clearTimeout(timeout)
                }
                resolve(value)
            }

            timeout = setTimeout(() => finish(false), timeoutMs)

            lock.inLock(async () => { })
                .then(() => finish(true))
                .catch(() => finish(false))
        })
    }

    private async waitForPromise(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
        if (timeoutMs <= 0) {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            let settled = false
            const timeout = setTimeout(() => finish(false), timeoutMs)
            const finish = (value: boolean) => {
                if (settled) return
                settled = true
                clearTimeout(timeout)
                resolve(value)
            }

            promise.then(() => finish(true)).catch(() => finish(true))
        })
    }

    private async waitForConnected(timeoutMs: number): Promise<boolean> {
        if (this.socket.connected) {
            return true
        }
        if (timeoutMs <= 0) {
            return false
        }

        return await new Promise<boolean>((resolve) => {
            let settled = false
            const cleanup = () => {
                clearTimeout(timeout)
                this.off('connection-start', onConnect)
            }
            const finish = (value: boolean) => {
                if (settled) return
                settled = true
                cleanup()
                resolve(value)
            }
            const onConnect = () => finish(true)
            const timeout = setTimeout(() => finish(false), timeoutMs)

            this.on('connection-start', onConnect)

            if (!this.awaitingMaterializedConnection) {
                this.socket.connect()
            }

            if (this.socket.connected) {
                finish(true)
            }
        })
    }

    /**
     * tiann/hapi#913: wait until any pending `update-metadata` writes have
     * been acked by the hub (or the timeout elapses). `updateMetadata` is
     * fire-and-forget at the call site because it's invoked on the hot path
     * for every turn; this helper lets the few callers who actually need
     * durability — fresh ACP session-id pre-registration is the canonical
     * case — synchronously gate on persistence without changing every
     * caller's signature.
     *
     * Returns true when the lock drained, false when the timeout fired.
     */
    async flushMetadata(timeoutMs: number = 5_000): Promise<boolean> {
        if (this.state !== 'active') {
            return false
        }
        return await this.drainLock(this.metadataLock, timeoutMs)
    }

    async flush(options?: { timeoutMs?: number }): Promise<boolean> {
        const deadlineMs = Date.now() + (options?.timeoutMs ?? 5_000)
        const remainingMs = () => Math.max(0, deadlineMs - Date.now())

        const materializationTask = this.materializationTask
        if (materializationTask) {
            this.materializationDrainRequested = true
            this.materializationRetryAbortController?.abort()
            if (!await this.waitForPromise(materializationTask, remainingMs())) {
                return false
            }
        }

        if (this.state !== 'active') {
            return false
        }

        if (!this.socket.connected) {
            const connected = await this.waitForConnected(remainingMs())
            if (!connected) {
                return false
            }
        }

        if (!await this.drainLock(this.metadataLock, remainingMs())) {
            return false
        }
        if (!await this.drainLock(this.agentStateLock, remainingMs())) {
            return false
        }

        if (remainingMs() === 0) {
            return false
        }

        const pingTimeoutMs = remainingMs()
        if (pingTimeoutMs === 0) {
            return false
        }

        try {
            await this.socket.timeout(pingTimeoutMs).emitWithAck('ping')
            this.awaitingMaterializedConnection = false
            return true
        } catch {
            return false
        }
    }

    close(): void {
        if (this.state === 'closed') {
            return
        }
        this.state = 'closed'
        this.materializationAbortController?.abort()
        this.materializationAbortController = null
        this.materializationRetryAbortController?.abort()
        this.materializationRetryAbortController = null
        this.awaitingMaterializedConnection = false
        this.pendingOutboundEvents.length = 0
        this.pendingMessages.length = 0
        this.pendingHubPromptEchoes.length = 0
        this.pendingConsumedAcks.clear()
        this.clearAgentTerminalLocalBuffer()
        this.clearAgentTerminalPendingOutput()
        this.agentTerminalActive = false
        this.latestKeepAlive = null
        this.rpcHandlerManager.onSocketDisconnect()
        this.terminalManager.closeAll()
        this.hubEntryUnsubscribe?.()
        this.hubEntryUnsubscribe = null
        if (this.ownsHubEntryManager) {
            this.hubEntryManager.dispose()
        }
        this.socket.disconnect()
    }
}
