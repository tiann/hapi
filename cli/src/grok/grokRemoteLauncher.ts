import { randomUUID } from 'node:crypto'
import { settleAcpLauncherShutdown } from '@/modules/common/remote/settleAcpLauncherShutdown'
import React from 'react'
import { logger } from '@/ui/logger'
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge'
import { convertAgentMessage } from '@/agent/messageConverter'
import type { GrokRuntime } from '@/agent/grokCliRuntime'
import type { AgentMessage, McpServerStdio, PromptContent } from '@/agent/types'
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase'
import { GrokDisplay } from '@/ui/ink/GrokDisplay'
import type { GrokSession } from './session'
import type { PermissionMode } from './types'
import {
    createGrokBackend,
    formatGrokError,
    isGrokAuthenticationError,
    isGrokBuildAuxiliaryQuotaError
} from './utils/grokBackend'
import { GrokPermissionHandler } from './utils/permissionHandler'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { getGrokTitleInstruction } from './utils/systemPrompt'
import { GrokConversationHistory } from './conversationHistory'
import { isObject } from '@hapi/protocol'

const PLAN_MODE_INSTRUCTION =
    'Work in plan-only mode. Analyze and propose a plan, but do not execute commands or modify files.'

type GrokRemoteLauncherOptions = {
    model?: string
    effort?: string
    runtime?: GrokRuntime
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
        const unified = this.opts.runtime?.kind === 'unified'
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
            const activeModel = this.currentBackendModel ?? this.opts.model ?? null
            if (isGrokBuildAuxiliaryQuotaError(`${error.message}\n${error.raw}`, activeModel)) {
                logger.debug('[grok-remote] Suppressed non-fatal grok-build session-title quota error', {
                    activeModel
                })
                return
            }
            logger.debug('[grok-remote] stderr error', error)
            const message = formatGrokError(error.message, this.opts.runtime)
            session.sendSessionEvent({ type: 'message', message })
            this.messageBuffer.addMessage(message, 'status')
        })

        const acpMcpServers = toAcpMcpServers(mcpServers)
        // A unified CLI may not recognize an older session id. Preserve the
        // original conversation so the user can retry with the right runtime.
        const strictResume = unified || session.client.getMetadata()?.forkedFrom != null
        const openNativeSession = async (open: () => Promise<string>): Promise<string> => {
            try {
                return await open()
            } catch (error) {
                if (!unified || this.shouldExit || !isGrokAuthenticationError(error)) throw error
                const offered = backend.getAuthMethodIds()
                const methodId = ['cached_token', 'grok.com', 'cursor_login'].find((method) => offered.includes(method))
                if (!methodId) throw error
                try {
                    await backend.sendExtensionRequest('authenticate', { methodId, _meta: { headless: true } }, { timeoutMs: 5_000 })
                } catch (authError) {
                    logger.debug('[grok-remote] Headless authentication failed', authError)
                    throw error
                }
                if (this.shouldExit) throw error
                return await open()
            }
        }
        let acpSessionId: string
        try {
            await backend.initialize()
            if (this.shouldExit) return
            if (session.sessionId) {
                const resumeId = session.sessionId
                try {
                    acpSessionId = await openNativeSession(() => backend.loadSession({
                        sessionId: resumeId,
                        cwd: session.path,
                        mcpServers: acpMcpServers
                    }))
                    if (unified && acpSessionId !== resumeId) {
                        throw new Error('Unified Grok Build returned a different session id when resuming')
                    }
                } catch (error) {
                    if (this.shouldExit) return
                    if (strictResume) {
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
                acpSessionId = await openNativeSession(() => backend.newSession({
                    cwd: session.path,
                    mcpServers: acpMcpServers
                }))
            }
            if (this.shouldExit) return
            const upgradeRuntime = unified && session.client.getMetadata()?.grokRuntime !== 'unified'
            session.registerExistingNativeSession(acpSessionId, upgradeRuntime ? 'unified' : undefined)
            if (upgradeRuntime) {
                const saved = await session.client.flushMetadata()
                if (this.shouldExit) return
                const metadata = session.client.getMetadata()
                if (!saved || metadata?.grokRuntime !== 'unified' || metadata.grokSessionId !== acpSessionId) {
                    throw new Error('Unable to persist the unified Grok Build session identity')
                }
            }
        } catch (error) {
            if (this.shouldExit) return
            const message = formatGrokError(error, this.opts.runtime)
            session.sendSessionEvent({ type: 'message', message })
            throw new Error(message, { cause: error })
        }

        if (this.shouldExit) return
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
        this.currentBackendModel = backend.getSessionModelsMetadata(acpSessionId)?.currentModelId
            ?? (unified ? null : this.opts.model ?? null)
        if (unified && this.opts.model && this.opts.model !== this.currentBackendModel) {
            try {
                await this.applyUnifiedModel(backend, acpSessionId, this.opts.model)
            } catch (error) {
                logger.warn('[grok-remote] Initial unified model switch failed', error)
                session.sendSessionEvent({ type: 'message', message: `Grok Build could not confirm model ${this.opts.model}.` })
            }
            if (this.shouldExit) return
            this.currentBackendModel = backend.getSessionModelsMetadata(acpSessionId)?.currentModelId ?? null
        }
        this.defaultBackendModel = this.currentBackendModel
        const effortMetadata = backend.getThoughtLevelConfigOption(acpSessionId)
        this.currentBackendEffort = effortMetadata?.currentValue ?? (unified ? null : this.opts.effort ?? null)
        this.defaultBackendEffort = this.currentBackendEffort
        if (unified && this.opts.effort && this.opts.effort !== this.currentBackendEffort) {
            try {
                await this.applyUnifiedEffort(backend, acpSessionId, this.opts.effort)
            } catch (error) {
                logger.warn('[grok-remote] Initial unified effort switch failed', error)
                session.sendSessionEvent({ type: 'message', message: `Grok Build could not confirm effort ${this.opts.effort}.` })
            }
            if (this.shouldExit) return
            this.currentBackendEffort = backend.getThoughtLevelConfigOption(acpSessionId)?.currentValue ?? null
        }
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
                autoPermissionModeSupported: !unified && backend.hasAvailableCommand(acpSessionId, 'auto')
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
        this.applyDisplayMode(session.getPermissionMode() as PermissionMode | undefined)
        this.messageBuffer.addMessage(`[MODEL:${this.currentBackendModel ?? 'default'}]`, 'system')

        this.setupAbortHandlers(session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            onSwitch: () => this.handleSwitchRequest()
        }, () => this.abortController.abort(),
        // A rejected cancel must not leave the loop on the aborted signal.
        () => { if (this.abortController.signal.aborted) this.abortController = new AbortController() })

        while (!this.shouldExit) {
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
                try {
                const requestedModel = batch.mode.model === null
                    ? this.defaultBackendModel
                    : batch.mode.model
                if (requestedModel && requestedModel !== this.currentBackendModel) {
                    try {
                        if (unified) {
                            await this.applyUnifiedModel(backend, acpSessionId, requestedModel)
                        } else {
                            await backend.setModel(acpSessionId, requestedModel, { flavor: 'grok' })
                        }
                        this.currentBackendModel = requestedModel
                        batch.mode.model = requestedModel
                    } catch (error) {
                        logger.warn('[grok-remote] Inline model switch failed', error)
                        if (unified) {
                            this.currentBackendModel = backend.getSessionModelsMetadata(acpSessionId)?.currentModelId ?? null
                        }
                        this.rollbackModel(batch, this.currentBackendModel)
                        session.sendSessionEvent({
                            type: 'message',
                            message: `Failed to switch Grok model to ${requestedModel}.`
                        })
                    }
                    if (unified) {
                        this.currentBackendEffort = backend.getThoughtLevelConfigOption(acpSessionId)?.currentValue ?? null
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
                        if (unified) {
                            await this.applyUnifiedEffort(backend, acpSessionId, requestedEffort)
                        } else {
                            await backend.setMode(acpSessionId, requestedEffort)
                        }
                        this.currentBackendEffort = requestedEffort
                        batch.mode.effort = requestedEffort
                    } catch (error) {
                        logger.warn('[grok-remote] Inline effort switch failed', error)
                        if (unified) {
                            this.currentBackendEffort = backend.getThoughtLevelConfigOption(acpSessionId)?.currentValue ?? null
                        }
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
                const message = formatGrokError(error, this.opts.runtime)
                logger.warn('[grok-remote] prompt failed', error)
                session.sendSessionEvent({ type: 'message', message: `Grok prompt failed: ${message}` })
                this.messageBuffer.addMessage(`Grok prompt failed: ${message}`, 'status')
            }
            } finally {
                this.conversationHistory.setBusy(false)
                session.onThinkingChange(false)
                await this.permissionHandler?.cancelAll('Prompt finished')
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

    private async applyUnifiedModel(
        backend: ReturnType<typeof createGrokBackend>,
        sessionId: string,
        model: string
    ): Promise<void> {
        const config = backend.getConfigOptionByCategory(sessionId, 'model')
        if (config?.options.some((option) => option.value === model)) {
            await backend.setConfigOption(sessionId, config.id, model)
        } else {
            // Omit the legacy flavor's optimistic model update before checking the result.
            await backend.setModel(sessionId, model)
        }
        if (backend.getSessionModelsMetadata(sessionId)?.currentModelId !== model) {
            throw new Error(`Unified Grok Build did not confirm model ${model}`)
        }
    }

    private async applyUnifiedEffort(
        backend: ReturnType<typeof createGrokBackend>,
        sessionId: string,
        effort: string
    ): Promise<void> {
        const config = backend.getThoughtLevelConfigOption(sessionId)
        if (!config?.options.some((option) => option.value === effort)) {
            throw new Error(`Unified Grok Build did not advertise effort ${effort}`)
        }
        await backend.setConfigOption(sessionId, config.id, effort)
        if (backend.getThoughtLevelConfigOption(sessionId)?.currentValue !== effort) {
            throw new Error(`Unified Grok Build did not confirm effort ${effort}`)
        }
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

        if (this.opts.runtime?.kind === 'unified') {
            if (permissionMode === 'auto') {
                throw new Error('Grok Auto permission mode is unavailable over unified ACP')
            }
            return
        }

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

    private async handleAbort(leavingRemote = false): Promise<void> {
        if (leavingRemote) {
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
    }
}

function toAcpMcpServers(config: Record<string, { command: string; args: string[] }>): McpServerStdio[] {
    return Object.entries(config).map(([name, entry]) => ({
        name,
        command: entry.command,
        args: entry.args,
        env: []
    }))
}

export async function grokRemoteLauncher(
    session: GrokSession,
    opts: GrokRemoteLauncherOptions
): Promise<'switch' | 'exit'> {
    return new GrokRemoteLauncher(session, opts).launch()
}
