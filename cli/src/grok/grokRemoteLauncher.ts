import { randomUUID } from 'node:crypto'
import { settleAcpLauncherShutdown } from '@/modules/common/remote/settleAcpLauncherShutdown'
import React from 'react'
import { logger } from '@/ui/logger'
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge'
import { convertAgentMessage } from '@/agent/messageConverter'
import { toAcpMcpServers } from '@/agent/backends/acp/toAcpMcpServers'
import { watchGrokSelfTurns } from '@/agent/backends/acp/grokSelfTurns'
import type { AgentMessage, PromptContent } from '@/agent/types'
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase'
import { GrokDisplay } from '@/ui/ink/GrokDisplay'
import type { GrokSession } from './session'
import type { GrokMode, PermissionMode } from './types'
import {
    createGrokBackend,
    formatGrokError,
    isGrokBuildAuxiliaryQuotaError,
    isGrokToolErrorDiagnostic
} from './utils/grokBackend'
import { GrokPermissionHandler } from './utils/permissionHandler'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { getGrokTitleInstruction } from './utils/systemPrompt'
import { GrokConversationHistory } from './conversationHistory'
import { isObject } from '@hapi/protocol'
import { reserveQueuedSteer } from '@/modules/common/remote/reserveQueuedSteer'
import { isAcpIndeterminateError } from '@/agent/backends/acp/AcpStdioTransport'

const PLAN_MODE_INSTRUCTION =
    'Work in plan-only mode. Analyze and propose a plan, but do not execute commands or modify files.'

/** Hub `SteerQueuedMessage` times out at 30s. An unanswered interject has to settle inside that. */
const GROK_INTERJECT_TIMEOUT_MS = 20_000
/** Not a live session. A determinate error other than method-not-found means the method exists. */
const GROK_INTERJECT_PROBE_SESSION_ID = 'hapi-interject-probe'

type GrokRemoteLauncherOptions = {
    model?: string
    effort?: string
    onModelRollback?: (model: string | null) => void
    onEffortRollback?: (effort: string | null) => void
    onPermissionModeRollback?: (mode: PermissionMode) => void
    onConfigDiscovered?: (config: { model: string | null; effort: string | null }) => void
}

export class GrokRemoteLauncher extends RemoteLauncherBase {
    private backend: ReturnType<typeof createGrokBackend> | null = null
    private shutdownRequested = false
    private disconnectPromise: Promise<void> | undefined
    private permissionHandler: GrokPermissionHandler | null = null
    private happyServer: { stop: () => void } | null = null
    private abortController = new AbortController()
    private displayPermissionMode: PermissionMode | null = null
    private readonly lastDisplayedToolCall = new Map<string, string>()
    private currentBackendModel: string | null = null
    private defaultBackendModel: string | null = null
    private currentBackendEffort: string | null = null
    private defaultBackendEffort: string | null = null
    private currentBackendPermissionMode: 'default' | 'auto' | null = null
    private instructionsSent = false
    /** A HAPI prompt owns the turn: from setup to its end. */
    private promptInFlight = false
    private selfTurns: { running: () => boolean } | null = null
    /**
     * Set only after `session/prompt` is on the wire, cleared when that request
     * is answered. The SDK still drains before the send and after the answer;
     * `_x.ai/interject` during either of those starts a separate turn.
     */
    private steerTurn: {
        acpSessionId: string
        permissionMode: PermissionMode
        model: string | null
        effort: string | null
    } | null = null
    /** In-flight steer handlers. The next drain waits so a restore cannot land behind a later row. */
    private readonly steerDrains = new Set<Promise<void>>()
    /** Wakes a drain wait when local handoff starts, without abandoning the interject reply. */
    private steerDrainRelease: (() => void) | null = null
    /** null until a probe or a real call settles. False stops advertising Steer. */
    private interjectSupported: boolean | null = null
    private interjectProbe: Promise<boolean> | null = null
    private readonly conversationHistory = new GrokConversationHistory(() => this.backend)

    constructor(
        private readonly session: GrokSession,
        private readonly opts: GrokRemoteLauncherOptions
    ) {
        super(process.env.DEBUG ? session.logPath : undefined)
    }

    public async launch(): Promise<RemoteLauncherExitReason> {
        let shutdown: Promise<void> | undefined
        const running = this.start({
            onExit: () => this.handleExitFromUi(),
            onSwitchToLocal: () => this.handleSwitchFromUi()
        }).catch((error) => {
            if (!this.shutdownRequested) throw error
            logger.debug('[grok-remote] Launcher failed during shutdown', error)
            return 'exit' as const
        })
        this.session.setKillHandler(() => shutdown ??= settleAcpLauncherShutdown({
            logTag: 'grok-remote',
            cancel: () => {
                this.shutdownRequested = true
                this.exitReason = 'exit'
                return this.requestExit('exit', () => this.handleAbort(true))
            },
            disconnect: () => this.backend ? this.disconnectBackend() : undefined,
            running
        }))
        try {
            const reason = await running
            return this.shutdownRequested ? 'exit' : reason
        } finally {
            this.session.setKillHandler(() => {})
        }
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(GrokDisplay, context)
    }

    protected async runMainLoop(): Promise<void> {
        const session = this.session
        const { server, mcpServers } = await buildHapiMcpBridge(session.client, {
            skillLookup: { workingDirectory: session.path, flavor: 'grok' }
        })
        this.happyServer = server
        if (this.shouldExit) return

        const backend = createGrokBackend({
            cwd: session.path,
            ...this.opts
        })
        this.backend = backend
        backend.setSessionInfoUpdateListener(({ title }) => {
            if (typeof title !== 'string') return
            session.client.sendClaudeSessionMessage({
                type: 'summary',
                summary: title,
                leafUuid: randomUUID()
            })
        })
        backend.onStderrError((error) => {
            if (isGrokToolErrorDiagnostic(error.raw)) {
                logger.debug('[grok-remote] Tool diagnostic on stderr', error)
                return
            }
            const activeModel = this.currentBackendModel ?? this.opts.model ?? null
            if (isGrokBuildAuxiliaryQuotaError(`${error.message}\n${error.raw}`, activeModel)) {
                logger.debug('[grok-remote] Suppressed non-fatal grok-build session-title quota error', {
                    activeModel
                })
                return
            }
            logger.debug('[grok-remote] stderr error', error)
            const message = formatGrokError(error.message)
            session.sendSessionEvent({ type: 'message', message })
            this.messageBuffer.addMessage(message, 'status')
        })

        await backend.initialize()
        if (this.shouldExit) return
        // Turns Grok starts by itself after a background task (#2930): show the work and mark the end.
        this.selfTurns = watchGrokSelfTurns(backend, {
            promptInFlight: () => this.promptInFlight,
            onStart: () => session.onThinkingChange(true),
            onMessage: (message) => this.handleAgentMessage(message),
            onEnd: () => {
                if (this.promptInFlight || this.shouldExit) return
                session.onThinkingChange(false)
                if (session.queue.size() === 0) session.sendSessionEvent({ type: 'ready' })
            }
        })

        const acpMcpServers = toAcpMcpServers(mcpServers)
        // Fork children must load the exact native id hub forked. Falling back to
        // newSession() would leave hydrated HAPI history without matching model context.
        const strictForkResume = session.client.getMetadata()?.forkedFrom != null
        let acpSessionId: string
        try {
            if (session.sessionId) {
                try {
                    acpSessionId = await backend.loadSession({
                        sessionId: session.sessionId,
                        cwd: session.path,
                        mcpServers: acpMcpServers
                    })
                } catch (error) {
                    if (this.shouldExit) return
                    if (strictForkResume) {
                        throw error
                    }
                    logger.warn('[grok-remote] resume failed, starting new session', error)
                    session.sendSessionEvent({
                        type: 'message',
                        message: 'Grok resume failed; starting a new session.'
                    })
                    acpSessionId = await backend.newSession({
                        cwd: session.path,
                        mcpServers: acpMcpServers
                    })
                }
            } else {
                acpSessionId = await backend.newSession({
                    cwd: session.path,
                    mcpServers: acpMcpServers
                })
            }
        } catch (error) {
            if (this.shouldExit) return
            const message = formatGrokError(error)
            session.sendSessionEvent({ type: 'message', message })
            throw new Error(message, { cause: error })
        }

        if (this.shouldExit) return
        session.registerExistingNativeSession(acpSessionId)
        this.conversationHistory.setSession(acpSessionId, session.path)
        this.conversationHistory.setPublishCapabilities(async () => {
            const conversationHistory = this.conversationHistory.getCapabilitiesForMetadata()?.conversationHistory
            try {
                session.client.updateMetadata((metadata) => {
                    const capabilities = { ...metadata?.capabilities }
                    delete capabilities.conversationHistory
                    if (conversationHistory) {
                        capabilities.conversationHistory = conversationHistory
                    }
                    return {
                        ...metadata,
                        path: metadata?.path ?? session.path,
                        host: metadata?.host ?? 'unknown',
                        capabilities,
                        conversationHistoryPoints: {
                            ...metadata?.conversationHistoryPoints,
                            ...this.conversationHistory.getHistoryPoints()
                        },
                        conversationHistoryIndexes: {
                            ...metadata?.conversationHistoryIndexes,
                            ...this.conversationHistory.getHistoryIndexes()
                        }
                    }
                })
            } catch {
                // best-effort; tests and transient hub disconnects must not crash the loop
            }
        })
        this.conversationHistory.restorePromptIndexes(
            typeof session.client.getMetadata === 'function'
                ? session.client.getMetadata()?.conversationHistoryIndexes
                : undefined
        )
        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ForkConversation, async (payload: unknown) => {
            const messageLocalId = isObject(payload) && typeof payload.messageLocalId === 'string'
                ? payload.messageLocalId
                : undefined
            return await this.conversationHistory.fork(messageLocalId)
        })
        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.RewindConversation, async (payload: unknown) => {
            if (!isObject(payload) || typeof payload.messageLocalId !== 'string') {
                throw new Error('messageLocalId is required')
            }
            return await this.conversationHistory.rewind(payload.messageLocalId)
        })
        void this.conversationHistory.probeCapabilities().catch(() => {})
        const modelMetadata = backend.getSessionModelsMetadata(acpSessionId)
        const effortMetadata = backend.getThoughtLevelConfigOption(acpSessionId)
        this.currentBackendModel = modelMetadata?.currentModelId ?? this.opts.model ?? null
        this.defaultBackendModel = this.currentBackendModel
        this.currentBackendEffort = effortMetadata?.currentValue ?? this.opts.effort ?? null
        this.defaultBackendEffort = this.currentBackendEffort
        this.opts.onConfigDiscovered?.({
            model: this.currentBackendModel,
            effort: this.currentBackendEffort
        })

        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ListGrokModels, async () => {
            const metadata = backend.getSessionModelsMetadata(acpSessionId)
            if (!metadata) return { success: false, error: 'Grok model metadata is not available' }
            return {
                success: true,
                availableModels: metadata.availableModels,
                currentModelId: metadata.currentModelId,
                autoPermissionModeSupported: backend.hasAvailableCommand(acpSessionId, 'auto')
            }
        })
        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ListGrokReasoningEffortOptions, async () => {
            const metadata = backend.getThoughtLevelConfigOption(acpSessionId)
            if (!metadata) return { success: false, error: 'Grok effort metadata is not available' }
            return {
                success: true,
                options: metadata.options,
                currentValue: metadata.currentValue ?? null
            }
        })
        this.permissionHandler = new GrokPermissionHandler(
            session.client,
            backend,
            () => session.getPermissionMode() as PermissionMode | undefined
        )
        session.client.rpcHandlerManager.registerHandler(
            RPC_METHODS.SteerQueuedMessage,
            async (payload: unknown) => {
                const done = this.handleSteer(payload)
                const settled = done.then(() => {}, () => {})
                this.steerDrains.add(settled)
                try {
                    return await done
                } finally {
                    this.steerDrains.delete(settled)
                }
            }
        )
        this.applyDisplayMode(session.getPermissionMode() as PermissionMode | undefined)
        this.messageBuffer.addMessage(`[MODEL:${this.currentBackendModel ?? 'default'}]`, 'system')

        this.setupAbortHandlers(session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            onSwitch: () => this.handleSwitchRequest()
        }, () => this.abortController.abort(),
        // A rejected cancel must not leave the loop on the aborted signal.
        () => { if (this.abortController.signal.aborted) this.abortController = new AbortController() })

        while (!this.shouldExit) {
            if (this.steerDrains.size > 0) {
                await this.waitForSteerDrains()
                continue
            }
            await this.waitForAbortBarrier();
            if (this.shouldExit) break
            const waitSignal = this.abortController.signal
            // Defer hub ack until the dispatch commit point below: a batch
            // dropped by a concurrent teardown must not be stamped `invoked`.
            const batch = await session.queue.waitForDeferredBatch(waitSignal)
            if (!batch) {
                if (waitSignal.aborted && !this.shouldExit) continue
                break
            }
            let batchSettled = false
            const requeue = () => {
                if (!session.queue.isClosed()) {
                    session.queue.unshiftBatch(batch)
                    batchSettled = true
                }
            }
            try {
                if (this.shouldExit) {
                    // Terminal teardown reset the queue while this batch sat in
                    // the wait: drop it un-ACKed and end.
                    break
                }

                // Hold the history busy flag across the whole turn setup
                // (model/permission sync, rewind-points, prompt). thinking waits
                // for the dispatch commit point so an aborted setup never
                // flickers the hub UI.
                this.conversationHistory.setBusy(true)
                this.promptInFlight = true
                let steeringPublished = false
                try {
                const requestedModel = batch.mode.model === null
                    ? this.defaultBackendModel
                    : batch.mode.model
                if (requestedModel && requestedModel !== this.currentBackendModel) {
                    try {
                        await backend.setModel(acpSessionId, requestedModel, { flavor: 'grok' })
                        this.currentBackendModel = requestedModel
                        batch.mode.model = requestedModel
                    } catch (error) {
                        logger.warn('[grok-remote] Inline model switch failed', error)
                        this.rollbackModel(batch, this.currentBackendModel)
                        session.sendSessionEvent({
                            type: 'message',
                            message: `Failed to switch Grok model to ${requestedModel}.`
                        })
                    }
                    if (this.shouldExit) {
                        break
                    }
                    if (waitSignal.aborted) {
                        requeue()
                        continue
                    }
                }

                const requestedEffort = batch.mode.effort === null
                    ? this.defaultBackendEffort
                    : batch.mode.effort
                if (requestedEffort && requestedEffort !== this.currentBackendEffort) {
                    try {
                        await backend.setMode(acpSessionId, requestedEffort)
                        this.currentBackendEffort = requestedEffort
                        batch.mode.effort = requestedEffort
                    } catch (error) {
                        logger.warn('[grok-remote] Inline effort switch failed', error)
                        this.rollbackEffort(batch, this.currentBackendEffort)
                        session.sendSessionEvent({
                            type: 'message',
                            message: `Failed to switch Grok effort to ${requestedEffort}.`
                        })
                    }
                    if (this.shouldExit) {
                        break
                    }
                    if (waitSignal.aborted) {
                        requeue()
                        continue
                    }
                }

                const requestedPermissionMode = batch.mode.permissionMode
                try {
                    await this.syncBackendPermissionMode(acpSessionId, requestedPermissionMode)
                } catch (error) {
                    logger.warn('[grok-remote] Inline permission mode switch failed', error)
                    const fallbackMode: PermissionMode = this.currentBackendPermissionMode ?? 'default'
                    this.rollbackPermissionMode(batch, fallbackMode)
                    session.sendSessionEvent({
                        type: 'message',
                        message: requestedPermissionMode === 'auto'
                            ? 'Grok Auto permission mode is not enabled for this account or CLI build; using Default.'
                            : `Failed to switch Grok permission mode to ${requestedPermissionMode}.`
                    })
                }
                if (this.shouldExit) {
                    break
                }
                if (waitSignal.aborted) {
                    requeue()
                    continue
                }

                this.applyDisplayMode(batch.mode.permissionMode)
                if (this.shouldExit) {
                    // Terminal teardown reset the queue: drop the un-ACKed batch
                    // and end.
                    break
                }
                if (waitSignal.aborted) {
                    // A plain Stop preserves the queue, and this batch was never
                    // hub-ACKed: put it back so it drains once the Stop settles
                    // instead of dispatching a cancelled turn.
                    requeue()
                    continue
                }
                const isSlashCommand = batch.message.trimStart().startsWith('/')
                let text = batch.mode.permissionMode === 'plan' && !isSlashCommand
                    ? `${PLAN_MODE_INSTRUCTION}\n\n${batch.message}`
                    : batch.message
                if (!this.instructionsSent && !isSlashCommand) {
                    text = `${getGrokTitleInstruction()}\n\n${text}`
                }
                const promptContent: PromptContent[] = [{ type: 'text', text }]
                const localId = batch.items
                    ?.map((item) => item.localId)
                    .find((id): id is string => typeof id === 'string' && id.length > 0)

                // Official prompt index: count rewind points before the prompt; the new
                // point lands at that index after a successful turn.
                let nextPromptIndex: number | null = null
                try {
                    const points = await backend.sendExtensionRequest<{ points?: unknown[] } | unknown[]>(
                        '_x.ai/rewind/points',
                        { sessionId: acpSessionId }
                    )
                    const list = Array.isArray(points)
                        ? points
                        : (isObject(points) && Array.isArray(points.points) ? points.points : null)
                    if (list) nextPromptIndex = list.length
                } catch {
                    nextPromptIndex = null
                }
                if (this.shouldExit) {
                    // Terminal teardown reset the queue while the rewind-points
                    // read awaited: drop the un-ACKed batch and end.
                    break
                }
                if (waitSignal.aborted) {
                    // Same plain-Stop preservation as above; the echo below has
                    // not run yet, so the re-dispatch echoes exactly once.
                    requeue()
                    continue
                }
                session.onThinkingChange(true)

                // Dispatch commit point: every pre-dispatch bail-out above
                // requeued the never-ACKed batch, so the hub ack only fires once
                // the turn is really going out.
                batchSettled = true
                session.queue.commitBatch(batch)

            this.messageBuffer.addMessage(batch.message, 'user')
            if (!this.instructionsSent && !isSlashCommand) {
                // Consumed only at the dispatch commit point: a pre-dispatch
                // bail-out requeues the batch and the retry re-injects.
                this.instructionsSent = true
            }
            try {
                await backend.prompt(acpSessionId, promptContent, (message: AgentMessage) => {
                    this.handleAgentMessage(message)
                }, isSlashCommand ? undefined : {
                    timing: {
                        onSent: () => {
                            const turn = {
                                acpSessionId,
                                permissionMode: batch.mode.permissionMode,
                                model: this.currentBackendModel,
                                effort: this.currentBackendEffort,
                            }
                            this.steerTurn = turn
                            // Peer explicit steer posts only while this is true.
                            // Older builds lack the method, so confirm it before advertising.
                            void this.confirmInterject(backend).then((supported) => {
                                if (!supported || this.steerTurn !== turn) return
                                this.publishSteering(true)
                                steeringPublished = true
                            })
                        },
                        onAnswered: () => {
                            this.steerTurn = null
                            if (!steeringPublished) return
                            steeringPublished = false
                            this.publishSteering(false)
                        },
                    },
                })
                if (localId && nextPromptIndex != null) {
                    this.conversationHistory.rememberPromptIndex(localId, nextPromptIndex)
                    session.client.updateMetadata((metadata) => ({
                        ...metadata,
                        path: metadata?.path ?? session.path,
                        host: metadata?.host ?? 'unknown',
                        conversationHistoryPoints: {
                            ...metadata?.conversationHistoryPoints,
                            [localId]: true as const
                        },
                        conversationHistoryIndexes: {
                            ...metadata?.conversationHistoryIndexes,
                            [localId]: nextPromptIndex
                        }
                    }))
                }
            } catch (error) {
                if (this.shouldExit) break
                const message = formatGrokError(error)
                logger.warn('[grok-remote] prompt failed', error)
                session.sendSessionEvent({ type: 'message', message: `Grok prompt failed: ${message}` })
                this.messageBuffer.addMessage(`Grok prompt failed: ${message}`, 'status')
            }
            } finally {
                this.steerTurn = null
                if (steeringPublished) this.publishSteering(false)
                this.conversationHistory.setBusy(false)
                this.promptInFlight = false
                // A self-started turn still running past this prompt keeps the session busy; it marks its own end too.
                session.onThinkingChange(this.selfTurns?.running() === true)
                await this.permissionHandler?.cancelAll('Prompt finished')
                // A reserved follow-up is already out of size(). Wait until it is
                // restored or consumed before telling the user the queue is idle.
                await this.waitForSteerDrains()
                if (session.queue.size() === 0 && !this.shouldExit) {
                    session.sendSessionEvent({ type: 'ready' })
                }
            }
            } finally {
                if (!batchSettled) {
                    session.queue.releaseBatch(batch)
                }
            }
        }
    }

    private async disconnectBackend(): Promise<void> {
        this.disconnectPromise ??= this.backend?.disconnect({ waitForTransport: true })
        await this.disconnectPromise
    }

    protected async cleanup(): Promise<void> {
        this.clearAbortHandlers(this.session.client.rpcHandlerManager)
        try {
            try {
                if (this.permissionHandler) {
                    await this.permissionHandler.cancelAll('Session ended')
                    this.permissionHandler = null
                }
            } finally {
                await this.disconnectBackend()
            }
        } catch (error) {
            if (!this.shutdownRequested) throw error
            logger.debug('[grok-remote] Error during launcher cleanup', error)
        } finally {
            this.backend = null
            if (this.happyServer) {
                this.happyServer.stop()
                this.happyServer = null
            }
        }
    }

    private handleAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(message, this.currentBackendModel)
        if (converted) this.session.sendAgentMessage(converted)

        switch (message.type) {
            case 'text':
                // Interim idle snapshots; the settled text arrives at the
                // segment boundary, which is what belongs in the local log.
                if (message.live) break
                this.messageBuffer.addMessage(message.text, 'assistant')
                break
            case 'reasoning':
                if (!message.live) {
                    this.messageBuffer.addMessage(`[Thinking] ${message.text.substring(0, 100)}...`, 'system')
                }
                break
            case 'tool_call': {
                const previous = this.lastDisplayedToolCall.get(message.id)
                if (previous !== message.name) {
                    this.lastDisplayedToolCall.set(message.id, message.name)
                    this.messageBuffer.addMessage(`Tool call: ${message.name}`, 'tool')
                }
                break
            }
            case 'tool_result':
                this.messageBuffer.addMessage('Tool result received', 'result')
                break
            case 'plan':
                this.messageBuffer.addMessage('Plan updated', 'status')
                break
            case 'error':
                this.messageBuffer.addMessage(message.message, 'status')
                break
            case 'generated_image':
                this.messageBuffer.addMessage(`Generated image: ${message.fileName}`, 'assistant')
                break
            case 'turn_complete':
                this.messageBuffer.addMessage('Turn complete', 'status')
                break
            case 'round_summary':
                break
            case 'usage':
                break
            default: {
                const exhaustive: never = message
                return exhaustive
            }
        }
    }

    private applyDisplayMode(permissionMode: PermissionMode | undefined): void {
        if (permissionMode && permissionMode !== this.displayPermissionMode) {
            this.displayPermissionMode = permissionMode
            this.messageBuffer.addMessage(`[MODE:${permissionMode}]`, 'system')
        }
    }

    private rollbackModel(batch: { mode: { model?: string | null } }, model: string | null): void {
        batch.mode.model = model
        this.session.setModel(model)
        this.session.pushKeepAlive()
        this.opts.onModelRollback?.(model)
    }

    private rollbackEffort(batch: { mode: { effort?: string | null } }, effort: string | null): void {
        batch.mode.effort = effort
        this.session.setEffort(effort)
        this.session.pushKeepAlive()
        this.opts.onEffortRollback?.(effort)
    }

    private rollbackPermissionMode(
        batch: { mode: { permissionMode: PermissionMode } },
        permissionMode: PermissionMode
    ): void {
        batch.mode.permissionMode = permissionMode
        this.session.setPermissionMode(permissionMode)
        this.session.pushKeepAlive()
        this.opts.onPermissionModeRollback?.(permissionMode)
    }

    private async syncBackendPermissionMode(
        sessionId: string,
        permissionMode: PermissionMode
    ): Promise<void> {
        if (!this.backend) return

        if (permissionMode === 'auto') {
            if (this.currentBackendPermissionMode === 'auto') return
            if (!this.backend.hasAvailableCommand(sessionId, 'auto')) {
                await this.setBackendDefaultPermissionMode(sessionId)
                throw new Error('Grok did not advertise the /auto command')
            }
            await this.backend.prompt(
                sessionId,
                [{ type: 'text', text: '/auto' }],
                () => undefined
            )
            this.currentBackendPermissionMode = 'auto'
            return
        }

        await this.setBackendDefaultPermissionMode(sessionId)
    }

    private async setBackendDefaultPermissionMode(sessionId: string): Promise<void> {
        if (!this.backend || this.currentBackendPermissionMode === 'default') return
        await this.backend.prompt(
            sessionId,
            [{ type: 'text', text: '/always-approve off' }],
            () => undefined
        )
        this.currentBackendPermissionMode = 'default'
    }

    private queuedSettingsMatchTurn(mode: GrokMode, turn: NonNullable<GrokRemoteLauncher['steerTurn']>): boolean {
        // null means "the discovered default"; omitted means "leave the current value".
        const model = mode.model === null ? this.defaultBackendModel : (mode.model ?? turn.model)
        const effort = mode.effort === null ? this.defaultBackendEffort : (mode.effort ?? turn.effort)
        return mode.permissionMode === turn.permissionMode && model === turn.model && effort === turn.effort
    }

    private publishSteering(active: boolean): void {
        this.session.client.updateAgentState((state) => ({ ...state, steeringActive: active }))
    }

    private confirmInterject(backend: NonNullable<GrokRemoteLauncher['backend']>): Promise<boolean> {
        if (this.interjectSupported !== null) return Promise.resolve(this.interjectSupported)
        this.interjectProbe ??= this.probeInterject(backend).finally(() => {
            this.interjectProbe = null
        })
        return this.interjectProbe
    }

    private async probeInterject(backend: NonNullable<GrokRemoteLauncher['backend']>): Promise<boolean> {
        try {
            await backend.sendExtensionRequest('_x.ai/interject', {
                sessionId: GROK_INTERJECT_PROBE_SESSION_ID,
                text: ''
            }, { timeoutMs: 5_000 })
            this.interjectSupported = true
        } catch (error) {
            if (isAcpIndeterminateError(error)) return false
            const message = error instanceof Error ? error.message : String(error)
            this.interjectSupported = !/method not found|-32601/i.test(message)
        }
        return this.interjectSupported === true
    }

    private noteInterjectMissing(error: unknown): void {
        const message = error instanceof Error ? error.message : String(error)
        if (!/method not found|-32601/i.test(message)) return
        this.interjectSupported = false
        this.publishSteering(false)
    }

    /**
     * Wait until in-flight steers settle. Local handoff releases the wait so a
     * missing interject reply cannot pin the launcher; the handler still settles
     * the hub row when the reply arrives.
     */
    private waitForSteerDrains(): Promise<void> {
        if (this.steerDrains.size === 0 || this.shouldExit) return Promise.resolve()
        const pending = Promise.all([...this.steerDrains]).then(() => {}, () => {})
        return new Promise((resolve) => {
            let settled = false
            const finish = () => {
                if (settled) return
                settled = true
                if (this.steerDrainRelease === release) this.steerDrainRelease = null
                resolve()
            }
            const release = () => {
                if (this.shouldExit) finish()
            }
            this.steerDrainRelease = release
            void pending.then(finish)
        })
    }

    /**
     * Hub RPC returns when Grok accepts the text. `_x.ai/interject` answers
     * immediately with `{ status: 'queued' }` (accepted into the running turn,
     * not "wait until the turn ends"). Calling it with no prompt in flight
     * starts a new turn, so this refuses unless `steerTurn` is still current,
     * and a success consumes the row so the drain does not send it again.
     */
    private async handleSteer(payload: unknown): Promise<{ steered: boolean; error?: string }> {
        const localId = isObject(payload) && typeof payload.localId === 'string' ? payload.localId : ''
        if (!localId) return { steered: false, error: 'Missing localId' }
        const turn = this.steerTurn
        const backend = this.backend
        if (!turn || !backend || this.shouldExit) {
            return { steered: false, error: 'No active steerable turn' }
        }
        if (this.permissionHandler?.hasPendingRequests()) {
            return { steered: false, error: 'Grok is waiting for your approval; respond to it, then steer' }
        }
        const reserved = reserveQueuedSteer(
            this.session.queue,
            localId,
            (item) => this.queuedSettingsMatchTurn(item.mode, turn),
            (message) => message.trimStart().startsWith('/')
        )
        if ('error' in reserved) return reserved
        const { reservation: taken } = reserved
        const session = this.session
        // A local handoff resets the queue before any native request. The row
        // was never sent, so the hub copy goes back to queued.
        const unsentReset = async (): Promise<boolean> => {
            if (taken.cancelReason !== 'queue-reset' || taken.originIndeterminate) return false
            // False means the hub did not confirm queued. Callers reconcile or retry.
            return await session.client.setSteerDeliveryState([localId], 'queued')
        }
        const reportAmbiguous = (): void => {
            // Grok is outside the hub's dispatch-owner reconciliation. A handoff
            // that already cancelled the local reservation still has to tell the
            // hub, or the row stays dispatching after this backend is gone.
            if (session.queue.markReservationIndeterminate(taken) || taken.cancelReason === 'queue-reset') {
                session.client.emitSteerIndeterminate([localId])
            }
        }
        if (!await session.client.setSteerDeliveryState([localId], 'dispatching')) {
            if (await unsentReset()) return { steered: false, error: 'Steer cancelled' }
            reportAmbiguous()
            return { steered: false, error: 'Steer state is indeterminate' }
        }
        let resolved = false
        const restoreQueued = async (): Promise<void> => {
            if (resolved) return
            resolved = true
            if (await unsentReset()) return
            if (!taken.originIndeterminate
                && !await session.client.setSteerDeliveryState([localId], 'queued')) {
                reportAmbiguous()
                return
            }
            // The hub accepted the queued restore. A handoff during that ack
            // must not overwrite it with indeterminate.
            if (taken.cancelReason === 'queue-reset') return
            if (taken.state !== 'dispatching' || !session.queue.restoreReservation(taken)) {
                session.client.emitSteerIndeterminate([localId])
            }
        }
        if (taken.state !== 'dispatching') {
            if (!await unsentReset()) session.client.emitSteerIndeterminate([localId])
            return { steered: false, error: 'Steer cancelled' }
        }
        if (this.steerTurn !== turn || this.backend !== backend || this.shouldExit || !backend.isPromptRequestInFlight()) {
            await restoreQueued()
            return { steered: false, error: 'No active steerable turn' }
        }
        if (this.permissionHandler?.hasPendingRequests()) {
            await restoreQueued()
            return { steered: false, error: 'Grok is waiting for your approval; respond to it, then steer' }
        }
        const text = taken.item.message
        if (!text.trim()) {
            await restoreQueued()
            return { steered: false, error: 'Failed to steer into the active turn' }
        }
        if (this.steerTurn !== turn || this.backend !== backend || this.shouldExit || !backend.isPromptRequestInFlight()) {
            await restoreQueued()
            return { steered: false, error: 'No active steerable turn' }
        }
        try {
            const result = await backend.sendExtensionRequest<{ status?: unknown }>(
                '_x.ai/interject',
                { sessionId: turn.acpSessionId, text },
                { timeoutMs: GROK_INTERJECT_TIMEOUT_MS }
            )
            if (!isObject(result) || result.status !== 'queued') {
                await restoreQueued()
                return { steered: false, error: 'Failed to steer into the active turn' }
            }
        } catch (error) {
            if (isAcpIndeterminateError(error)) {
                if (!resolved) {
                    resolved = true
                    reportAmbiguous()
                }
                return { steered: false, error: 'Steer outcome is being reconciled' }
            }
            this.noteInterjectMissing(error)
            logger.debug('[grok-remote] steer failed', error)
            await restoreQueued()
            return { steered: false, error: 'Failed to steer into the active turn' }
        }
        if (resolved) return { steered: false, error: 'Steer cancelled' }
        resolved = true
        session.queue.commitReservation(taken)
        this.messageBuffer.addMessage(text, 'user')
        session.client.emitMessagesConsumed([localId], { steered: true })
        return { steered: true }
    }

    private async handleAbort(leavingRemote = false): Promise<void> {
        this.steerTurn = null
        this.publishSteering(false)
        if (leavingRemote) {
            this.steerDrainRelease?.()
            // Terminal switch/exit must unpark a waiting loop iteration
            // before the teardown's awaits: a batch arriving meanwhile would
            // otherwise be dequeued and hub-ACKed against the still-live
            // signal and dropped after the teardown resets the queue
            // (mirrors dsh's entry abort-and-replace).
            this.abortController.abort()
            this.abortController = new AbortController()
        }
        if (this.backend && this.session.sessionId) {
            await this.backend.cancelPrompt(this.session.sessionId)
        }
        await this.permissionHandler?.cancelAll('User aborted')
        // Plain Stop preserves the pending queue for the next drain; only
        // terminal cleanup (exit / switch-to-local) resets it.
        if (leavingRemote) {
            this.session.queue.reset()
        }
        this.session.onThinkingChange(false)
        this.abortController.abort()
        this.abortController = new AbortController()
        this.messageBuffer.addMessage('Turn aborted', 'status')
    }

    private async handleExitFromUi(): Promise<void> {
        await this.requestExit('exit', () => this.handleAbort(true))
    }

    private async handleSwitchFromUi(): Promise<void> {
        await this.requestExit('switch', () => this.handleAbort(true))
    }

    private async handleSwitchRequest(): Promise<void> {
        await this.requestExit('switch', () => this.handleAbort(true))
    }

    protected override onTerminalTeardownRejected(): void {
        // A rejected terminal teardown still owes the queue reset and the
        // dequeue-signal abort, or an idle waiter parks forever on the
        // un-aborted signal and start() never reaches cleanup().
        this.session.queue.reset()
        this.abortController.abort()
        this.steerDrainRelease?.()
    }
}

export async function grokRemoteLauncher(
    session: GrokSession,
    opts: GrokRemoteLauncherOptions
): Promise<'switch' | 'exit'> {
    return new GrokRemoteLauncher(session, opts).launch()
}
