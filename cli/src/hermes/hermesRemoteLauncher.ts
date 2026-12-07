import React from 'react'
import { RPC_METHODS } from '@hapi/protocol'
import { getBuiltinSlashCommands, mergeSlashCommands } from '@hapi/protocol/slashCommands'
import { logger } from '@/ui/logger'
import { convertAgentMessage } from '@/agent/messageConverter'
import { createAcpSessionTitleSync, registerAcpSessionTitleSync, type AcpSessionTitleController } from '@/agent/acpSessionTitle'
import type { AcpAvailableCommand, AcpSdkBackend } from '@/agent/backends/acp'
import { isAcpIndeterminateError } from '@/agent/backends/acp/AcpStdioTransport'
import type { AgentMessage, McpServerStdio } from '@/agent/types'
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge'
import { AcpPermissionHandler } from '@/modules/common/permission/AcpPermissionHandler'
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase'
import { settleAcpLauncherShutdown } from '@/modules/common/remote/settleAcpLauncherShutdown'
import {
    listSlashCommands,
    type ListSlashCommandsResponse,
    type SlashCommand
} from '@/modules/common/slashCommands'
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay'
import type { HermesSession } from './session'
import { hermesAcpModeForPermission, type HermesPermissionMode } from './types'
import { createHermesBackend } from './utils/hermesBackend'
import { buildHermesPromptContent } from './utils/hermesPromptContent'

type HermesModelsReadiness = {
    backend: AcpSdkBackend | null
    promise: Promise<string>
    resolve: (acpSessionId: string) => void
    reject: (error: unknown) => void
    settled: boolean
}

function toAcpMcpServers(config: Record<string, { command: string; args: string[] }>): McpServerStdio[] {
    return Object.entries(config).map(([name, entry]) => ({
        name,
        command: entry.command,
        args: entry.args,
        env: []
    }))
}

export class HermesRemoteLauncher extends RemoteLauncherBase {
    private backend: AcpSdkBackend | null = null
    private permissionHandler: AcpPermissionHandler | null = null
    private happyServer: { stop: () => void } | null = null
    private acpMcpServers: McpServerStdio[] = []
    private titleSync: AcpSessionTitleController | null = null
    private abortController = new AbortController()
    private shutdownRequested = false
    private disconnectPromise: Promise<void> | undefined
    private acpSessionId: string | null = null
    private modelsReadiness: HermesModelsReadiness | null = null
    private cachedAvailableCommands: AcpAvailableCommand[] = []
    private hasReceivedAvailableCommands = false
    private availableCommandsWaiters: Array<() => void> = []
    private currentBackendModel: string | null = null
    private initialBackendModel: string | null = null
    private currentBackendPermissionMode: HermesPermissionMode = 'default'
    private abortGeneration = 0
    private terminalAbortCount = 0

    constructor(
        private readonly session: HermesSession,
        private readonly opts: {
            model?: string
            permissionMode?: HermesPermissionMode
            onModelRollback?: (model: string | null) => void
            onPermissionModeRollback?: (mode: HermesPermissionMode) => void
            onConfigDiscovered?: (model: string | null) => void
        } = {}
    ) {
        super(process.env.DEBUG ? session.logPath : undefined)
    }

    public async launch(): Promise<RemoteLauncherExitReason> {
        let shutdown: Promise<void> | undefined
        const running = this.start({
            onExit: () => this.handleExitFromUi()
        }).catch((error) => {
            if (!this.shutdownRequested) throw error
            logger.debug('[hermes-remote] Launcher failed during shutdown', error)
            return 'exit' as const
        })
        this.session.setKillHandler(() => shutdown ??= settleAcpLauncherShutdown({
            logTag: 'hermes-remote',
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
        return React.createElement(RemoteModeDisplay, {
            ...context,
            agentLabel: 'Hermes'
        })
    }

    protected getCurrentSessionId(): string | null {
        return this.acpSessionId
    }

    private armModelsReadiness(): HermesModelsReadiness {
        if (this.modelsReadiness && !this.modelsReadiness.settled) {
            return this.modelsReadiness
        }
        let resolve!: (acpSessionId: string) => void
        let reject!: (error: unknown) => void
        const promise = new Promise<string>((res, rej) => {
            resolve = res
            reject = rej
        })
        // Prevent unhandled rejections if no catalog RPC caller awaits a failed startup.
        void promise.catch(() => {})
        const readiness: HermesModelsReadiness = {
            backend: null,
            promise,
            resolve,
            reject,
            settled: false
        }
        this.modelsReadiness = readiness
        return readiness
    }

    private settleModelsReadinessSuccess(readiness: HermesModelsReadiness, backend: AcpSdkBackend, sessionId: string): void {
        if (readiness.settled) return
        readiness.backend = backend
        readiness.settled = true
        readiness.resolve(sessionId)
    }

    private settleModelsReadinessFailure(readiness: HermesModelsReadiness, error: unknown): void {
        if (readiness.settled) return
        readiness.settled = true
        readiness.reject(error)
    }

    private recordAvailableCommands(commands: AcpAvailableCommand[]): void {
        this.hasReceivedAvailableCommands = true
        this.cachedAvailableCommands = commands.map((command) => ({ ...command }))
        this.session.client.updateMetadata((metadata) => ({
            ...metadata,
            slashCommands: commands.map((command) => command.name)
        }))
        for (const resolve of this.availableCommandsWaiters.splice(0)) {
            resolve()
        }
    }

    private async handleListSlashCommands(): Promise<ListSlashCommandsResponse> {
        if (this.modelsReadiness) {
            await this.modelsReadiness.promise.catch(() => {})
        }
        if (!this.hasReceivedAvailableCommands && this.backend) {
            const existing = this.backend.getAvailableCommands(this.acpSessionId)
            if (existing.length > 0) {
                this.recordAvailableCommands(existing)
            } else {
                await new Promise<void>((resolve) => {
                    const waiter = () => {
                        clearTimeout(timer)
                        resolve()
                    }
                    const timer = setTimeout(() => {
                        const idx = this.availableCommandsWaiters.indexOf(waiter)
                        if (idx >= 0) this.availableCommandsWaiters.splice(idx, 1)
                        resolve()
                    }, 250)
                    timer.unref?.()
                    this.availableCommandsWaiters.push(waiter)
                })
            }
        }
        const baseCommands = await listSlashCommands('hermes', this.session.path)
            .catch(() => getBuiltinSlashCommands('hermes'))
        const negotiated: SlashCommand[] = this.cachedAvailableCommands.map((command) => ({
            name: command.name,
            description: command.description,
            source: 'builtin'
        }))
        return {
            success: true,
            commands: mergeSlashCommands([...baseCommands, ...negotiated])
        }
    }

    private async establishBackend(opts: { respawn: boolean }): Promise<void> {
        const readiness = this.armModelsReadiness()
        const session = this.session
        const backend = createHermesBackend(process.env, { spawnCwd: session.path })
        this.backend = backend
        this.disconnectPromise = undefined
        this.hasReceivedAvailableCommands = false

        if (this.titleSync) {
            registerAcpSessionTitleSync(backend, session.client, this.titleSync)
        }
        backend.setUsageUpdateListener((message) => {
            this.handleAgentMessage(message)
        })
        backend.setAvailableCommandsUpdateListener((_sessionId, commands) => {
            this.recordAvailableCommands(commands)
        })
        backend.onStderrError((error) => {
            logger.debug('[hermes-remote] stderr error', error)
            session.sendSessionEvent({ type: 'message', message: error.message })
            this.messageBuffer.addMessage(error.message, 'status')
        })

        try {
            await backend.initialize()
            if (this.shouldExit) {
                this.settleModelsReadinessFailure(readiness, new Error('Hermes launcher exited'))
                return
            }

            const resumeSessionId = this.acpSessionId ?? session.sessionId
            let acpSessionId: string
            if (resumeSessionId) {
                try {
                    acpSessionId = await backend.suppressUpdatesDuring(() =>
                        backend.loadSession(
                            {
                                sessionId: resumeSessionId,
                                cwd: session.path,
                                mcpServers: this.acpMcpServers
                            },
                            { rejectEmptyResult: true }
                        )
                    )
                } catch (error) {
                    if (this.shouldExit) {
                        this.settleModelsReadinessFailure(readiness, error)
                        return
                    }
                    logger.warn('[hermes-remote] session/load failed, starting new session', error)
                    session.sendSessionEvent({
                        type: 'message',
                        message: 'Hermes session could not be resumed; starting a new session.'
                    })
                    acpSessionId = await backend.newSession({
                        cwd: session.path,
                        mcpServers: this.acpMcpServers
                    })
                }
            } else {
                acpSessionId = await backend.newSession({
                    cwd: session.path,
                    mcpServers: this.acpMcpServers
                })
            }

            if (this.shouldExit) {
                this.settleModelsReadinessFailure(readiness, new Error('Hermes launcher exited'))
                return
            }

            this.acpSessionId = acpSessionId
            session.onSessionFound(acpSessionId)

            // Hermes titles dangerous-command permission requests with free-text
            // shell commands ("<description>: <command>"). Disable substring/exact
            // tool-name auto-approval hints so command text can never spoof
            // auto-approval in default or acceptEdits mode. Keep autoApproveOnce
            // enabled so yolo approvals never leave standing grants after switching
            // back to default mode.
            this.permissionHandler = new AcpPermissionHandler(
                session.client,
                backend,
                () => session.getPermissionMode(),
                {
                    autoApprovalRules: {
                        alwaysToolNameHints: [],
                        alwaysToolIdHints: [],
                        exactToolNames: []
                    },
                    autoApproveOnce: true
                }
            )

            const serverDefaultModel = backend.getSessionModelsMetadata(acpSessionId)?.currentModelId ?? null
            if (!opts.respawn || this.initialBackendModel === null) {
                this.initialBackendModel = serverDefaultModel
            }

            const desiredPermissionMode = (opts.respawn
                ? this.currentBackendPermissionMode
                : (this.opts.permissionMode ?? (session.getPermissionMode() as HermesPermissionMode | undefined) ?? 'default'))
            this.currentBackendPermissionMode = 'default'
            if (desiredPermissionMode !== 'default') {
                await this.applyPermissionMode(backend, acpSessionId, desiredPermissionMode)
            }

            const desiredModel = opts.respawn ? this.currentBackendModel : (this.opts.model ?? null)
            let effectiveModel = serverDefaultModel
            if (desiredModel && desiredModel !== serverDefaultModel) {
                const switched = await this.applyModelSwitch(backend, acpSessionId, desiredModel, serverDefaultModel)
                effectiveModel = switched
            }
            this.currentBackendModel = effectiveModel
            if (!opts.respawn && !this.opts.model && effectiveModel) {
                this.opts.onConfigDiscovered?.(effectiveModel)
            }

            const existingCommands = backend.getAvailableCommands(acpSessionId)
            if (existingCommands.length > 0) {
                this.recordAvailableCommands(existingCommands)
            }

            this.settleModelsReadinessSuccess(readiness, backend, acpSessionId)
        } catch (error) {
            this.settleModelsReadinessFailure(readiness, error)
            this.backend = null
            this.acpSessionId = null
            this.permissionHandler = null
            await backend.disconnect({ waitForTransport: true }).catch(() => {})
            throw error
        }
    }

    private async applyPermissionMode(
        backend: AcpSdkBackend,
        acpSessionId: string,
        mode: HermesPermissionMode
    ): Promise<HermesPermissionMode> {
        const acpModeId = hermesAcpModeForPermission(mode)
        try {
            await backend.setMode(acpSessionId, acpModeId)
            this.currentBackendPermissionMode = mode
            return mode
        } catch (error) {
            logger.warn('[hermes-remote] Failed to switch permission mode', { mode, acpModeId, error })
            this.session.sendSessionEvent({
                type: 'message',
                message: `Failed to switch Hermes permission mode to ${mode}. Continuing with ${this.currentBackendPermissionMode}.`
            })
            this.opts.onPermissionModeRollback?.(this.currentBackendPermissionMode)
            return this.currentBackendPermissionMode
        }
    }

    private async applyModelSwitch(
        backend: AcpSdkBackend,
        acpSessionId: string,
        targetModel: string,
        fallbackModel: string | null
    ): Promise<string | null> {
        try {
            await backend.setModel(acpSessionId, targetModel, { flavor: 'hermes' })
            this.currentBackendModel = targetModel
            return targetModel
        } catch (error) {
            logger.warn('[hermes-remote] Failed to switch model', { targetModel, error })
            this.session.sendSessionEvent({
                type: 'message',
                message: fallbackModel
                    ? `Failed to switch Hermes model to ${targetModel}. Continuing with ${fallbackModel}.`
                    : `Failed to switch Hermes model to ${targetModel}.`
            })
            this.opts.onModelRollback?.(fallbackModel)
            return fallbackModel
        }
    }

    private async respawnBackend(): Promise<void> {
        const previous = this.backend
        this.backend = null
        this.acpSessionId = null
        this.permissionHandler = null
        this.modelsReadiness = null
        if (previous) {
            await previous.disconnect({ waitForTransport: true }).catch(() => {})
        }
        await this.establishBackend({ respawn: true })
    }

    protected async runMainLoop(): Promise<void> {
        const session = this.session
        const messageBuffer = this.messageBuffer

        this.armModelsReadiness()
        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ListHermesModels, async () => {
            const readiness = this.modelsReadiness
            if (!readiness) {
                return { success: false, error: 'Hermes session is not available' }
            }
            let acpSessionId: string
            try {
                acpSessionId = await readiness.promise
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                return { success: false, error: `Hermes session is not available: ${message}` }
            }
            const metadata = readiness.backend?.getSessionModelsMetadata(acpSessionId)
            if (!metadata) {
                return { success: false, error: 'Hermes model metadata is not available' }
            }
            return {
                success: true,
                availableModels: metadata.availableModels,
                currentModelId: this.currentBackendModel ?? metadata.currentModelId
            }
        })
        session.client.rpcHandlerManager.registerHandler(
            RPC_METHODS.ListSlashCommands,
            async () => await this.handleListSlashCommands()
        )

        const titleSync = createAcpSessionTitleSync(session.client)
        this.titleSync = titleSync
        const { server: happyServer, mcpServers } = await buildHapiMcpBridge(session.client, {
            onChangeTitle: () => titleSync.markManualTitle(),
            skillLookup: { workingDirectory: session.path, flavor: 'hermes' }
        })
        this.happyServer = happyServer
        this.acpMcpServers = toAcpMcpServers(mcpServers)
        if (this.shouldExit) return

        this.setupAbortHandlers(
            session.client.rpcHandlerManager,
            {
                onAbort: () => this.handleAbort(),
                onSwitch: () => this.handleExitFromUi()
            },
            () => this.abortController.abort(),
            () => {
                if (this.abortController.signal.aborted) {
                    this.abortController = new AbortController()
                }
            }
        )

        await this.establishBackend({ respawn: false })
        if (this.shouldExit) return

        const sendReady = () => {
            session.sendSessionEvent({ type: 'ready' })
        }

        while (!this.shouldExit) {
            await this.waitForAbortBarrier()
            if (this.shouldExit) break

            const waitSignal = this.abortController.signal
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
                    break
                }

                const generationAtDequeue = this.abortGeneration
                const terminalAbortsAtDequeue = this.terminalAbortCount

                if (!this.backend || !this.acpSessionId || !this.backend.isTransportAlive()) {
                    let reconnected = false
                    try {
                        await this.respawnBackend()
                        reconnected = true
                    } catch (error) {
                        const message = error instanceof Error ? error.message : String(error)
                        logger.warn('[hermes-remote] reconnect failed', { message })
                        session.sendSessionEvent({
                            type: 'message',
                            message: `Hermes reconnect failed: ${message}`
                        })
                        messageBuffer.addMessage(`Hermes reconnect failed: ${message}`, 'status')
                    }
                    if (!reconnected) {
                        if (
                            generationAtDequeue !== this.abortGeneration
                            && !this.shouldExit
                            && terminalAbortsAtDequeue === this.terminalAbortCount
                        ) {
                            requeue()
                        }
                        continue
                    }
                    if (this.shouldExit) break
                    if (generationAtDequeue !== this.abortGeneration || waitSignal.aborted) {
                        if (terminalAbortsAtDequeue === this.terminalAbortCount) {
                            requeue()
                        }
                        continue
                    }
                }

                const backend = this.backend
                const acpSessionId = this.acpSessionId
                if (!backend || !acpSessionId) {
                    continue
                }

                if (batch.mode.permissionMode !== this.currentBackendPermissionMode) {
                    const effectiveMode = await this.applyPermissionMode(backend, acpSessionId, batch.mode.permissionMode)
                    batch.mode.permissionMode = effectiveMode
                    if (this.shouldExit) break
                    if (generationAtDequeue !== this.abortGeneration || waitSignal.aborted) {
                        if (terminalAbortsAtDequeue === this.terminalAbortCount) requeue()
                        continue
                    }
                }

                const targetModel = batch.mode.model === null
                    ? this.initialBackendModel
                    : batch.mode.model
                if (targetModel && targetModel !== this.currentBackendModel) {
                    const previousModel = this.currentBackendModel
                    const effectiveModel = await this.applyModelSwitch(backend, acpSessionId, targetModel, previousModel)
                    batch.mode.model = effectiveModel
                    if (this.shouldExit) break
                    if (generationAtDequeue !== this.abortGeneration || waitSignal.aborted) {
                        if (terminalAbortsAtDequeue === this.terminalAbortCount) requeue()
                        continue
                    }
                }

                const promptContent = await buildHermesPromptContent(
                    backend,
                    batch.message,
                    batch.mode.imageAttachments,
                    {
                        sessionId: session.client.sessionId,
                        onNotice: (notice) => {
                            session.sendSessionEvent({ type: 'message', message: notice })
                            messageBuffer.addMessage(notice, 'status')
                        }
                    }
                )
                if (this.shouldExit) break
                if (generationAtDequeue !== this.abortGeneration || waitSignal.aborted) {
                    if (terminalAbortsAtDequeue === this.terminalAbortCount) requeue()
                    continue
                }

                batchSettled = true
                session.queue.commitBatch(batch)

                messageBuffer.addMessage(batch.message, 'user')
                session.onThinkingChange(true)

                try {
                    await backend.prompt(acpSessionId, promptContent, (message: AgentMessage) => {
                        this.handleAgentMessage(message)
                    })
                    void backend.refreshSessionInfo(acpSessionId, session.path)
                } catch (error) {
                    if (this.shouldExit) break
                    const errorMessage = error instanceof Error ? error.message : String(error)
                    logger.warn('[hermes-remote] prompt failed', { message: errorMessage })
                    if (isAcpIndeterminateError(error) || !backend.isTransportAlive()) {
                        this.backend = null
                        this.acpSessionId = null
                        this.permissionHandler = null
                        await backend.disconnect({ waitForTransport: true }).catch(() => {})
                    }
                    session.sendSessionEvent({
                        type: 'message',
                        message: `Hermes prompt failed: ${errorMessage}`
                    })
                    messageBuffer.addMessage(`Hermes prompt failed: ${errorMessage}`, 'status')
                } finally {
                    session.onThinkingChange(false)
                    await this.permissionHandler?.cancelAll('Prompt finished')
                    if (session.queue.size() === 0 && !this.shouldExit) {
                        sendReady()
                    }
                }
            } finally {
                if (!batchSettled) {
                    session.queue.releaseBatch(batch)
                }
            }
        }
    }

    private handleAgentMessage(message: AgentMessage): void {
        if (message.type === 'text' && message.text.trim()) {
            this.messageBuffer.addMessage(message.text, 'assistant')
        } else if (message.type === 'tool_call') {
            this.messageBuffer.addMessage(`Using tool: ${message.title ?? message.name}`, 'tool')
        } else if (message.type === 'tool_result') {
            this.messageBuffer.addMessage(`Tool ${message.status}: ${message.id}`, 'result')
        } else if (message.type === 'error') {
            this.messageBuffer.addMessage(`Error: ${message.message}`, 'status')
        }

        const converted = convertAgentMessage(message, this.currentBackendModel)
        if (!converted) return

        this.session.sendAgentMessage(converted)
    }

    private async disconnectBackend(): Promise<void> {
        const backend = this.backend
        this.disconnectPromise ??= backend?.disconnect({ waitForTransport: true })
        await this.disconnectPromise
    }

    private async handleAbort(isTerminal = false): Promise<void> {
        this.abortGeneration++
        if (isTerminal) {
            this.terminalAbortCount++
        }
        this.abortController.abort()
        if (isTerminal) {
            this.session.queue.reset()
        }
        try {
            if (this.backend && this.acpSessionId) {
                await this.backend.cancelPrompt(this.acpSessionId)
            }
        } catch (error) {
            logger.debug('[hermes-remote] cancelPrompt failed', error)
        }
        await this.permissionHandler?.cancelAll(isTerminal ? 'Session terminated' : 'Aborted by user')
        if (!isTerminal && !this.shouldExit) {
            this.abortController = new AbortController()
        }
    }

    private async handleExitFromUi(): Promise<void> {
        await this.requestExit('exit', () => this.handleAbort(true))
    }

    protected async cleanup(): Promise<void> {
        this.abortController.abort()
        for (const resolve of this.availableCommandsWaiters.splice(0)) {
            resolve()
        }
        if (this.modelsReadiness && !this.modelsReadiness.settled) {
            this.settleModelsReadinessFailure(this.modelsReadiness, new Error('Hermes launcher closed'))
        }
        await this.permissionHandler?.cancelAll('Hermes session closed')
        this.permissionHandler = null
        try {
            await this.disconnectBackend()
        } catch (error) {
            logger.debug('[hermes-remote] Error disconnecting backend', error)
        }
        this.backend = null
        this.acpSessionId = null
        try {
            this.happyServer?.stop()
        } catch (error) {
            logger.debug('[hermes-remote] Error stopping HAPI MCP server', error)
        }
        this.happyServer = null
    }
}
