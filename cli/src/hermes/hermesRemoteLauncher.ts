import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import React from 'react'
import { RPC_METHODS } from '@hapi/protocol'
import { getBuiltinSlashCommands, mergeSlashCommands } from '@hapi/protocol/slashCommands'
import { logger } from '@/ui/logger'
import { convertAgentMessage } from '@/agent/messageConverter'
import { createAcpSessionTitleSync, registerAcpSessionTitleSync, type AcpSessionTitleController } from '@/agent/acpSessionTitle'
import { AcpEmptyLoadResultError, type AcpAvailableCommand, type AcpSdkBackend } from '@/agent/backends/acp'
import { toAcpMcpServers } from '@/agent/backends/acp/toAcpMcpServers'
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
import type { ListSlashCommandsResponse, SlashCommand } from '@/modules/common/slashCommands'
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
    private cachedAvailableCommands: AcpAvailableCommand[] | null = null
    private availableCommandsWaiters: Array<() => void> = []
    private currentBackendModel: string | null = null
    private initialBackendModel: string | null = null
    private currentBackendPermissionMode: HermesPermissionMode | null = null
    private activePermissionMode: HermesPermissionMode | null = null
    private permissionChange?: Promise<void>
    private pendingPreparation?: Promise<unknown>
    private abortGeneration = 0
    private readonly pendingConsumptionReceipts = new Map<string, {
        localIds: string[]
        options: { clearQueuedThinkingGrace?: boolean; maintenance?: boolean; claimId: string }
    }>()

    constructor(
        private readonly session: HermesSession,
        private readonly opts: {
            model?: string
            onModelRollback?: (model: string | null, revision: number) => void
            onConfigDiscovered?: (model: string | null, revision?: number) => void
        } = {}
    ) {
        super(process.env.DEBUG ? session.logPath : undefined)
    }

    public async launch(): Promise<RemoteLauncherExitReason> {
        let shutdown: Promise<void> | undefined
        const running = this.start({
            onExit: () => this.session.kill()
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

    public async applyPermissionMode(mode: HermesPermissionMode): Promise<void> {
        while (this.permissionChange) await this.permissionChange
        const active = this.activePermissionMode
        if (this.backend && this.acpSessionId && active && mode !== active) {
            const change = this.changeActiveMode(this.backend, this.acpSessionId, active, mode)
            this.permissionChange = change.catch(() => {})
            try {
                await change
            } finally {
                this.permissionChange = undefined
            }
        }
        this.session.setPermissionMode(mode)
    }

    private async changeActiveMode(
        backend: AcpSdkBackend, sessionId: string, active: HermesPermissionMode, mode: HermesPermissionMode
    ): Promise<void> {
        const downgrade = active === 'yolo' || mode === 'default'
        if (downgrade) this.activePermissionMode = mode
        try {
            await backend.sendExtensionRequest('session/set_mode', {
                sessionId, modeId: hermesAcpModeForPermission(mode)
            }, { timeoutMs: 5000 })
            if (this.backend !== backend) return
            this.currentBackendPermissionMode = mode
            if (this.activePermissionMode !== null) this.activePermissionMode = mode
        } catch (error) {
            const uncertain = isAcpIndeterminateError(error)
            if (!downgrade && !uncertain) throw error
            logger.warn('[hermes-remote] Live permission change failed, stopping turn', error)
            this.currentBackendPermissionMode = null
            await this.handleAbort(false, uncertain)
            if (!downgrade) throw error
        }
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
        const supported = commands.filter(command => command.name.toLowerCase() !== 'steer')
        if (isDeepStrictEqual(this.cachedAvailableCommands, supported)) return
        this.cachedAvailableCommands = supported.map((command) => ({ ...command }))
        const revision = randomUUID()
        this.session.client.updateMetadata((metadata) => ({
            ...metadata,
            hermesCatalogRevision: revision,
            slashCommands: supported.map((command) => command.name)
        }))
        for (const resolve of this.availableCommandsWaiters.splice(0)) {
            resolve()
        }
    }

    private async handleListSlashCommands(): Promise<ListSlashCommandsResponse> {
        if (this.modelsReadiness) {
            await this.modelsReadiness.promise.catch(() => {})
        }
        if (!this.cachedAvailableCommands && this.backend) {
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
        if (this.cachedAvailableCommands === null) {
            return { success: true, commands: getBuiltinSlashCommands('hermes') }
        }
        const negotiated: SlashCommand[] = this.cachedAvailableCommands.map((command) => ({
            name: command.name,
            description: command.description,
            source: 'builtin'
        }))
        return {
            success: true,
            commands: mergeSlashCommands(negotiated)
        }
    }

    private async establishBackend(opts: { respawn: boolean; signal?: AbortSignal }): Promise<void> {
        const readiness = this.armModelsReadiness()
        const session = this.session
        const backend = createHermesBackend(process.env, { spawnCwd: session.path })
        this.backend = backend
        this.disconnectPromise = undefined
        this.cachedAvailableCommands = null
        const previous = session.client.getMetadata()
        if (opts.respawn || previous?.hermesCatalogRevision || previous?.slashCommands?.length) {
            const revision = randomUUID()
            session.client.updateMetadata(metadata => ({ ...metadata, hermesCatalogRevision: revision, slashCommands: [] }))
        }

        if (this.titleSync) {
            registerAcpSessionTitleSync(backend, session.client, this.titleSync)
        }
        backend.setUsageUpdateListener((message) => {
            this.handleAgentMessage(message)
        })
        backend.setAvailableCommandsUpdateListener((_sessionId, commands) => {
            if (this.backend === backend) this.recordAvailableCommands(commands)
        })
        backend.onStderrError((error) => {
            logger.debug('[hermes-remote] stderr error', error)
            session.sendSessionEvent({ type: 'message', message: error.message })
            this.messageBuffer.addMessage(error.message, 'status')
        })

        try {
            await backend.initialize()
            opts.signal?.throwIfAborted()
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
                            { rejectEmptyResult: true, signal: opts.signal }
                        )
                    )
                } catch (error) {
                    opts.signal?.throwIfAborted()
                    if (this.shouldExit) {
                        this.settleModelsReadinessFailure(readiness, error)
                        return
                    }
                    if (!(error instanceof AcpEmptyLoadResultError)) throw error
                    logger.warn('[hermes-remote] stored session missing, starting new session', error)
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
                () => this.activePermissionMode === session.getPermissionMode() ? this.activePermissionMode : 'default',
                {
                    autoApprovalRules: {
                        alwaysToolNameHints: [],
                        alwaysToolIdHints: [],
                        exactToolNames: []
                    },
                    autoApproveOnce: true,
                    strictApprovalOptions: true,
                    abortPrompt: () => this.runAbortUnderBarrier(() => this.handleAbort()),
                    requiresUser: request => !request.options.some(option => option.kind === 'allow_once')
                }
            )

            const serverDefaultModel = backend.getSessionModelsMetadata(acpSessionId)?.currentModelId ?? null
            if (!opts.respawn || this.initialBackendModel === null) {
                this.initialBackendModel = serverDefaultModel
            }

            this.currentBackendPermissionMode = null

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
            await this.disconnectBackend(backend).catch(() => {})
            throw error
        }
    }

    private async applyModelSwitch(
        backend: AcpSdkBackend,
        acpSessionId: string,
        targetModel: string,
        fallbackModel: string | null,
        revision: number | null = 0
    ): Promise<string | null> {
        try {
            await backend.setModel(acpSessionId, targetModel, { flavor: 'hermes' })
            this.currentBackendModel = targetModel
            return targetModel
        } catch (error) {
            if (isAcpIndeterminateError(error)) {
                this.currentBackendModel = null
                await this.disconnectBackend()
                throw error
            }
            if (!backend.isTransportAlive()) throw error
            logger.warn('[hermes-remote] Failed to switch model', { targetModel, error })
            this.session.sendSessionEvent({
                type: 'message',
                message: fallbackModel
                    ? `Failed to switch Hermes model to ${targetModel}. Continuing with ${fallbackModel}.`
                    : `Failed to switch Hermes model to ${targetModel}.`
            })
            if (revision !== null) this.opts.onModelRollback?.(fallbackModel, revision)
            return fallbackModel
        }
    }

    private async respawnBackend(signal: AbortSignal): Promise<void> {
        const previous = this.backend
        this.backend = null
        this.acpSessionId = null
        this.permissionHandler = null
        this.modelsReadiness = null
        if (previous) {
            await this.disconnectBackend(previous).catch(() => {})
        }
        signal.throwIfAborted()
        await this.establishBackend({ respawn: true, signal })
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
                onSwitch: () => this.session.kill()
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
        session.client.emitSessionReady()
        session.client.onReconnect(() => {
            if (this.shouldExit) return
            this.flushPendingConsumptionReceipts()
            session.client.emitSessionReady()
        })

        const sendReady = () => {
            session.sendSessionEvent({ type: 'ready' })
        }

        const requestedPermissionMode = (): HermesPermissionMode => {
            const mode = session.getPermissionMode()
            return mode === 'yolo' || mode === 'acceptEdits' ? mode : 'default'
        }
        let retryDelayMs = 0
        let commandModelRevision: number | undefined
        while (!this.shouldExit) {
            await this.waitForAbortBarrier()
            if (this.shouldExit) break

            const waitSignal = this.abortController.signal
            if (retryDelayMs > 0 && session.queue.size() > 0) {
                await delay(retryDelayMs, undefined, { signal: waitSignal }).catch(error => {
                    if (!waitSignal.aborted) throw error
                })
            }
            const batch = await session.queue.waitForDeferredBatch(waitSignal)
            if (!batch) {
                if (waitSignal.aborted && !this.shouldExit) continue
                break
            }

            const generationAtDequeue = this.abortGeneration
            const canSend = () => !this.shouldExit && !waitSignal.aborted && generationAtDequeue === this.abortGeneration
            let retry = false
            let dispatchStarted = false
            let reserved = false
            let settled = false
            const localIds = batch.items.flatMap(item => item.localId ? [item.localId] : [])
            const claimId = randomUUID()
            const consume = (options?: { clearQueuedThinkingGrace?: boolean; maintenance?: boolean }) => {
                settled = true
                session.queue.releaseBatch(batch)
                this.emitConsumptionReceipt(localIds, { claimId, ...options })
            }
            const persistDelivery = async (state: 'queued' | 'dispatching') => {
                let backoff = 500
                do {
                    const ack = await session.client.setMessageDeliveryState(localIds, state, claimId)
                    if (ack?.ok) return true
                    if (ack?.queuedLocalIds) {
                        session.queue.releaseBatch(batch)
                        if (canSend()) {
                            const remaining = new Set(ack.queuedLocalIds)
                            const items = batch.items.filter(item => !item.localId || remaining.delete(item.localId))
                            session.queue.unshiftBatch({ ...batch, items })
                        } else if (!this.shouldExit) session.client.emitMessagesNotDispatched(ack.queuedLocalIds, 'cancel')
                        settled = true
                        return false
                    }
                    if (!canSend()) break
                    await delay(backoff, undefined, { signal: waitSignal }).catch(error => {
                        if (!waitSignal.aborted) throw error
                    })
                    backoff = Math.min(backoff * 2, 5000)
                } while (canSend())
                return false
            }
            const claimDispatch = async () => {
                if (!localIds.length) return canSend()
                reserved = true
                return await persistDelivery('dispatching') && canSend()
            }
            const commandModel = batch.isolate && !batch.mode.attachments?.length
                ? /^\/model[ \t]+(.+)$/i.exec(batch.message.trim())?.[1]?.trim()
                : undefined

            try {
                if (!canSend()) continue
                let operation = 'reconnect'
                let mode: HermesPermissionMode
                try {
                    if (!this.backend || !this.acpSessionId || !this.backend.isTransportAlive()) {
                        await this.trackPreparation(this.respawnBackend(waitSignal))
                        if (!canSend()) continue
                    }
                    if (!this.backend || !this.acpSessionId) throw new Error('Hermes session is not available')
                    mode = requestedPermissionMode()
                    if (mode !== this.currentBackendPermissionMode) {
                        operation = `switch to ${mode}`
                        this.currentBackendPermissionMode = null
                        await this.trackPreparation(this.backend.setMode(this.acpSessionId, hermesAcpModeForPermission(mode)))
                        this.currentBackendPermissionMode = mode
                    }
                    if (!canSend()) continue
                    if (commandModel) {
                        if (!await claimDispatch()) continue
                        if (!this.backend.isTransportAlive()) throw new Error('Hermes exited while claiming the model command')
                    }
                    const preference = commandModelRevision !== undefined && commandModelRevision === batch.mode.modelRevision
                        ? this.currentBackendModel
                        : batch.mode.model
                    const targetModel = commandModel ?? (preference === null ? this.initialBackendModel : preference)
                    if (targetModel && targetModel !== this.currentBackendModel) {
                        operation = 'model switch'
                        dispatchStarted = Boolean(commandModel)
                        const applied = await this.trackPreparation(this.applyModelSwitch(
                            this.backend, this.acpSessionId, targetModel, this.currentBackendModel,
                            commandModel ? null : batch.mode.modelRevision
                        ))
                        if (!commandModel) batch.mode.model = applied
                    }
                } catch (error) {
                    if (!canSend() || session.queue.isClosed()) continue
                    logger.warn(`[hermes-remote] ${operation} failed`, error)
                    if (dispatchStarted) {
                        session.sendSessionEvent({ type: 'error', message: 'Hermes did not confirm the model change. Check the current model before retrying.' })
                        continue
                    }
                    if (retryDelayMs === 0) {
                        const detail = error instanceof Error ? error.message : String(error)
                        const message = `Hermes ${operation} failed: ${detail}. Message still queued. Retrying.`
                        session.sendSessionEvent({ type: 'message', message })
                        messageBuffer.addMessage(message, 'status')
                    }
                    retryDelayMs = retryDelayMs === 0 ? 1000 : Math.min(retryDelayMs * 2, 30_000)
                    retry = true
                    continue
                }

                if (!canSend() && !dispatchStarted) continue
                retryDelayMs = 0
                const backend = this.backend
                const acpSessionId = this.acpSessionId

                if (commandModel) {
                    if (this.currentBackendModel === commandModel) {
                        commandModelRevision = batch.mode.modelRevision
                        this.opts.onConfigDiscovered?.(commandModel, commandModelRevision)
                        session.sendSessionEvent({ type: 'message', message: `Hermes model switched to ${commandModel}.` })
                    }
                    const idle = session.queue.size() === 0 && !this.shouldExit
                    consume(idle ? { clearQueuedThinkingGrace: true } : { maintenance: true })
                    if (idle) {
                        session.onThinkingChange(false)
                        sendReady()
                    }
                    continue
                }

                const promptContent = await buildHermesPromptContent(
                    backend,
                    batch.message,
                    batch.mode.attachments,
                    {
                        sessionId: session.client.sessionId,
                        onNotice: (notice) => {
                            session.sendSessionEvent({ type: 'message', message: notice })
                            messageBuffer.addMessage(notice, 'status')
                        }
                    }
                )
                if (!canSend()) continue
                if (!promptContent?.some(part => part.type !== 'text' || part.text.trim())) {
                    session.queue.releaseBatch(batch)
                    session.client.emitMessagesNotDispatched(localIds, 'hold')
                    settled = true
                    session.sendSessionEvent({
                        type: 'error',
                        message: 'Nothing was sent. Edit the queued message to re-upload or remove unavailable attachments.'
                    })
                    continue
                }
                if (!await claimDispatch()) continue
                session.onThinkingChange(true)

                try {
                    const sent = await backend.prompt(acpSessionId, promptContent, (message: AgentMessage) => {
                        this.handleAgentMessage(message)
                    }, {
                        shouldSend: () => {
                            dispatchStarted = canSend() && backend.isTransportAlive() && requestedPermissionMode() === mode
                            if (dispatchStarted) this.activePermissionMode = mode
                            return dispatchStarted
                        },
                        timing: {
                            onSent: () => {
                                consume()
                                messageBuffer.addMessage(batch.message, 'user')
                            }
                        }
                    })
                    if (sent) void backend.refreshSessionInfo(acpSessionId, session.path)
                    else retry = canSend()
                } catch (error) {
                    if (this.shouldExit) break
                    const errorMessage = error instanceof Error ? error.message : String(error)
                    logger.warn('[hermes-remote] prompt failed', { message: errorMessage })
                    if (isAcpIndeterminateError(error) || !backend.isTransportAlive()) {
                        this.backend = null
                        this.acpSessionId = null
                        await this.permissionHandler?.cancelAll('Hermes disconnected')
                        this.permissionHandler = null
                        await this.disconnectBackend(backend).catch(() => {})
                    }
                    session.sendSessionEvent({
                        type: 'message',
                        message: `Hermes prompt failed: ${errorMessage}`
                    })
                    messageBuffer.addMessage(`Hermes prompt failed: ${errorMessage}`, 'status')
                } finally {
                    this.activePermissionMode = null
                    await this.permissionChange
                    session.onThinkingChange(false)
                    await this.permissionHandler?.cancelAll('Prompt finished')
                    if (!retry && session.queue.size() === 0 && !this.shouldExit) {
                        sendReady()
                    }
                }
            } finally {
                if (!settled && reserved && !dispatchStarted) {
                    if (this.shouldExit) {
                        await Promise.race([
                            session.client.setMessageDeliveryState(localIds, 'queued', claimId),
                            delay(1000, undefined, { ref: false })
                        ])
                    } else if (!waitSignal.aborted) {
                        await persistDelivery('queued')
                    }
                }
                if (!settled) {
                    if (retry && canSend() && !session.queue.isClosed()) {
                        session.queue.unshiftBatch(batch)
                    } else {
                        session.queue.releaseBatch(batch)
                        if (!this.shouldExit) {
                            if (waitSignal.aborted && !dispatchStarted) {
                                if (reserved) session.client.emitMessagesNotDispatched(localIds, 'cancel', claimId)
                                else session.client.emitMessagesNotDispatched(localIds, 'cancel')
                            } else session.client.emitSteerIndeterminate(localIds)
                        }
                    }
                }
            }
        }
    }

    private emitConsumptionReceipt(
        localIds: string[],
        options: { clearQueuedThinkingGrace?: boolean; maintenance?: boolean; claimId: string }
    ): void {
        if (localIds.length === 0) return
        const result = this.session.client.emitMessagesConsumed(localIds, options)
        if (result instanceof Promise) {
            this.pendingConsumptionReceipts.set(options.claimId, { localIds, options })
            void result.then((ack) => {
                if (ack !== null) {
                    this.pendingConsumptionReceipts.delete(options.claimId)
                }
            }, () => {
                // Keep receipt until a subsequent reconnect receives a hub acknowledgement.
            })
        }
    }

    private flushPendingConsumptionReceipts(): void {
        for (const receipt of this.pendingConsumptionReceipts.values()) {
            this.emitConsumptionReceipt(receipt.localIds, receipt.options)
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

    private async disconnectBackend(backend = this.backend): Promise<void> {
        this.disconnectPromise ??= backend?.disconnect({ waitForTransport: true })
        await this.disconnectPromise
    }

    private async trackPreparation<Result>(request: Promise<Result>): Promise<Result> {
        this.pendingPreparation = request
        try {
            return await request
        } finally {
            this.pendingPreparation = undefined
        }
    }

    private async handleAbort(isTerminal = false, disconnect = false): Promise<void> {
        const backend = this.backend
        const preparation = this.pendingPreparation
        const active = this.activePermissionMode !== null
        this.abortGeneration++
        this.activePermissionMode = null
        this.abortController.abort()
        if (isTerminal) {
            this.session.queue.reset()
        }
        try {
            if (backend && this.acpSessionId) {
                await backend.cancelPrompt(this.acpSessionId)
            }
        } catch (error) {
            logger.debug('[hermes-remote] cancelPrompt failed', error)
        }
        await this.permissionHandler?.cancelAll(isTerminal ? 'Session terminated' : 'Aborted by user')
        if (!isTerminal && !this.shouldExit) {
            if (backend && (active || preparation || disconnect)) {
                const stopped = !disconnect && await Promise.race([
                    (preparation ?? backend.waitForResponseComplete()).then(() => true, () => true),
                    delay(1500, false, { ref: false })
                ])
                if (!stopped && this.backend === backend) await this.disconnectBackend()
            }
            this.abortController = new AbortController()
        }
    }

    protected async cleanup(): Promise<void> {
        this.abortController.abort()
        this.session.client.onReconnect(null)
        this.pendingConsumptionReceipts.clear()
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
