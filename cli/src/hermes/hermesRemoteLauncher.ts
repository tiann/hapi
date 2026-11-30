import React from 'react'
import { setTimeout as delay } from 'node:timers/promises'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { HermesModelSummary } from '@hapi/protocol/apiTypes'
import type { HermesPermissionMode } from '@hapi/protocol/modes'
import { createAcpSessionTitleSync, registerAcpSessionTitleSync } from '@/agent/acpSessionTitle'
import { isAcpIndeterminateError } from '@/agent/backends/acp/AcpStdioTransport'
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge'
import { logger } from '@/ui/logger'
import { convertAgentMessage } from '@/agent/messageConverter'
import { deriveToolName } from '@/agent/utils'
import type { AgentMessage, McpServerStdio, PermissionRequest, PromptContent } from '@/agent/types'
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase'
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay'
import { AcpPermissionHandler } from '@/modules/common/permission/AcpPermissionHandler'
import { createHermesBackend } from './utils/hermesBackend'
import {
    normalizeHermesCurrentModelId,
    resolveHermesConfigModels
} from './utils/hermesConfiguredModels'
import type { HermesSession } from './session'

const HERMES_READ_ONLY_TOOL_NAMES = new Set([
    'read',
    'read_file',
    'read file',
    'view_file',
    'grep',
    'grep_search',
    'glob',
    'search',
    'find_by_name',
    'list_files',
    'list files',
    'list_dir',
    'list_peers',
    'list peer sessions'
])

const HERMES_READ_ONLY_DISALLOWED_HINTS = [
    'write',
    'edit',
    'create',
    'delete',
    'patch',
    'fs-edit',
    'ping_peer',
    'ping peer',
    'inspect_peer',
    'inspect peer',
    'spawn_peer',
    'spawn peer',
    'link_pr',
    'link pull request',
    'exec',
    'shell',
    'bash',
    'terminal',
    'command',
    'run_command',
    'run command'
]

/**
 * Allows read-only auto-approval only for known read/search/think requests;
 * shell execution and untyped command requests remain interactive.
 */
export function isHermesReadOnlyAutoApprovable(request: PermissionRequest): boolean {
    const lowerTool = deriveToolName({
        title: request.title,
        kind: request.kind,
        rawInput: request.rawInput
    }).trim().toLowerCase()
    if (HERMES_READ_ONLY_DISALLOWED_HINTS.some((hint) => lowerTool.includes(hint))) {
        return false
    }
    if (request.kind === 'read' || request.kind === 'search' || request.kind === 'think') {
        return true
    }
    if (request.kind == null && HERMES_READ_ONLY_TOOL_NAMES.has(lowerTool)) {
        return true
    }
    return false
}

/**
 * Detects a user-declined guarded model switch (`model_switch_cancelled`) so
 * the launcher treats it as a settled decision instead of re-prompting on a timer.
 */
export function isDeclinedModelSwitchError(error: unknown): boolean {
    const parts: string[] = []
    if (error instanceof Error) {
        parts.push(error.message)
    } else if (typeof error === 'string') {
        parts.push(error)
    }
    if (error && typeof error === 'object') {
        const record = error as Record<string, unknown>
        if (typeof record.code === 'string') parts.push(record.code)
        if (typeof record.reason === 'string') parts.push(record.reason)
        if (record.data !== undefined) {
            try {
                parts.push(typeof record.data === 'string' ? record.data : JSON.stringify(record.data))
            } catch {
                // ignore unserializable error payloads
            }
        }
    }
    const combined = parts.join(' ').toLowerCase()
    return combined.includes('model_switch_cancelled')
        || combined.includes('switch_cancelled')
        || combined.includes('model switch cancelled')
        || combined.includes('model switch canceled')
}

function mapPermissionModeToHermesAcpMode(mode: HermesPermissionMode | undefined): string {
    switch (mode) {
        case 'yolo':
            return 'dont_ask'
        case 'safe-yolo':
            return 'accept_edits'
        case 'read-only':
        case 'default':
        default:
            return 'default'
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

function isClosedTransportError(
    backend: ReturnType<typeof createHermesBackend>,
    error: unknown
): boolean {
    if (isAcpIndeterminateError(error)) return true
    if (typeof (backend as { isTransportAlive?: () => boolean }).isTransportAlive === 'function'
        && !(backend as { isTransportAlive: () => boolean }).isTransportAlive()) {
        return true
    }
    const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
    return message.includes('acp transport is closed')
        || message.includes('acp transport not initialized')
        || message.includes('acp transport closed')
        || message.includes('acp process exited')
}

function hasNonEmptyStringField(obj: Record<string, unknown>, ...keys: string[]): boolean {
    return keys.some((key) => typeof obj[key] === 'string' && (obj[key] as string).trim().length > 0)
}

function hasNonEmptyArrayField(obj: Record<string, unknown>, ...keys: string[]): boolean {
    return keys.some((key) => Array.isArray(obj[key]) && (obj[key] as unknown[]).length > 0)
}

/**
 * Hermes v0.22.0 returns an empty successful `session/load` result when the native
 * session no longer exists. Require at least one valid ACP session payload field
 * (and matching sessionId if returned) before accepting the resume.
 */
export function validateHermesLoadSessionResponse(response: unknown, requestedSessionId: string): void {
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
        throw new Error(`Hermes native session ${requestedSessionId} could not be resumed: empty session/load response`)
    }
    const record = response as Record<string, unknown>
    const returnedSessionId = typeof record.sessionId === 'string'
        ? record.sessionId.trim()
        : typeof record.session_id === 'string'
            ? record.session_id.trim()
            : ''
    if (returnedSessionId && returnedSessionId !== requestedSessionId) {
        throw new Error(`Hermes resumed unexpected session ${returnedSessionId} instead of ${requestedSessionId}`)
    }
    if (returnedSessionId === requestedSessionId) {
        return
    }
    const models = record.models && typeof record.models === 'object' && !Array.isArray(record.models)
        ? record.models as Record<string, unknown>
        : null
    const modes = record.modes && typeof record.modes === 'object' && !Array.isArray(record.modes)
        ? record.modes as Record<string, unknown>
        : null
    const hasModels = Boolean(models && (
        hasNonEmptyStringField(models, 'currentModelId', 'current_model_id')
        || hasNonEmptyArrayField(models, 'availableModels', 'available_models')
    ))
    const hasTopLevelModels = hasNonEmptyStringField(record, 'currentModelId', 'current_model_id')
        || hasNonEmptyArrayField(record, 'availableModels', 'available_models')
    const hasModes = Boolean(modes && (
        hasNonEmptyStringField(modes, 'currentModeId', 'current_mode_id')
        || hasNonEmptyArrayField(modes, 'availableModes', 'available_modes')
    ))
    const hasConfigOptions = hasNonEmptyArrayField(record, 'configOptions', 'config_options')
    if (!hasModels && !hasTopLevelModels && !hasModes && !hasConfigOptions) {
        throw new Error(`Hermes native session ${requestedSessionId} could not be resumed: empty session/load response`)
    }
}

export function parseHermesModelSlashCommand(text: string): string | null {
    const trimmed = text.trim()
    if (trimmed.includes('\n') || trimmed.includes('\r')) {
        return null
    }
    const match = /^\/model[ \t]+(\S.*)$/i.exec(trimmed)
    return match ? match[1].trim() : null
}

/**
 * Normalizes standalone `/compress` and `/compact` commands to whichever
 * context-compression command the connected Hermes ACP server advertises
 * (Hermes v0.23+ advertises `compress`; older servers advertised `compact`).
 */
export function normalizeHermesCompressionSlashCommand(
    text: string,
    availableCommands?: ReadonlyArray<{ name: string }>
): string {
    const trimmed = text.trim()
    if (trimmed.includes('\n') || trimmed.includes('\r')) {
        return text
    }
    const match = /^\/(compress|compact)([ \t]+.*)?$/i.exec(trimmed)
    if (!match) return text
    const names = new Set((availableCommands ?? []).map((cmd) => cmd.name.trim().toLowerCase()))
    const suffix = match[2] ?? ''
    if (names.has('compact') && !names.has('compress')) {
        return `/compact${suffix}`
    }
    if (names.has('compress') && !names.has('compact')) {
        return `/compress${suffix}`
    }
    return match[1].toLowerCase() === 'compact' && names.size === 0
        ? `/compress${suffix}`
        : text
}

type DeferredHermesBatch = NonNullable<Awaited<ReturnType<HermesSession['queue']['waitForDeferredBatch']>>>

function computeBatchNotificationKey(batch: DeferredHermesBatch): string {
    return batch.items
        .map((item, idx) => item.localId ?? `${idx}:${item.message}`)
        .join('\u0000')
}

interface FailedModelSwitchState {
    /** `null` represents an explicit reset to Default (`initialBackendModel`). */
    requestedModel: string | null
    revision: number | undefined
    /** Settled rejections (such as a declined confirmation) wait for a new user choice instead of timer-retrying. */
    settled: boolean
    lastMessage: string
    notifiedBatchKey: string | null
    delayMs: number
}

const MAX_MODEL_RETRY_DELAY_MS = 10_000

export class HermesRemoteLauncher extends RemoteLauncherBase {
    private backend: ReturnType<typeof createHermesBackend> | null = null
    private permissionHandler: AcpPermissionHandler | null = null
    private happyServer: { stop: () => void } | null = null
    private abortController = new AbortController()
    private currentBackendModel: string | null = null
    private currentBackendModelRevision: number | undefined = undefined
    private slashOverridePickerRevision: number | undefined = undefined
    private initialBackendModel: string | null = null
    private currentBackendAcpMode: string | null = null
    private activeTurnPermissionMode: HermesPermissionMode | undefined = undefined
    private modelWaitWake: (() => void) | null = null
    private failedModelSwitch: FailedModelSwitchState | null = null

    constructor(
        private readonly session: HermesSession,
        private readonly opts: {
            model?: string
            configPath?: string
            initialModelRevision?: number
            modelRetryDelayMs?: number
            getModelPreference?: () => { model: string | null | undefined; revision: number }
            onConfigDiscovered?: (model: string | null, revision?: number) => void
            onModelChanged?: (model: string | null, revision?: number) => boolean | void
        } = {}
    ) {
        super(process.env.DEBUG ? session.logPath : undefined)
    }

    private get initialModelRetryDelayMs(): number {
        return Math.max(10, this.opts.modelRetryDelayMs ?? 1_000)
    }

    notifyModelPreferenceChanged(): void {
        this.wakeModelWait()
    }

    notifyQueueChanged(): void {
        this.wakeModelWait()
    }

    private wakeModelWait(): void {
        const wake = this.modelWaitWake
        if (!wake) return
        this.modelWaitWake = null
        wake()
    }

    private hasQueuedModelSlashCommand(): boolean {
        return this.session.queue.queue.some((item) => parseHermesModelSlashCommand(item.message) !== null)
    }

    private promoteRecoveryModelSlashCommand(): void {
        if (this.failedModelSwitch === null) return
        const items = this.session.queue.queue
        const idx = items.findIndex((item) => parseHermesModelSlashCommand(item.message) !== null)
        if (idx <= 0) {
            if (idx === 0) {
                items[0]!.isolate = true
            }
            return
        }
        const [slashItem] = items.splice(idx, 1)
        if (!slashItem) return
        slashItem.isolate = true
        items.unshift(slashItem)
    }

    private waitForModelWake(ms: number | null, signal: AbortSignal): Promise<void> {
        if (signal.aborted || (this.failedModelSwitch !== null && this.hasQueuedModelSlashCommand())) {
            return Promise.resolve()
        }
        return new Promise<void>((resolve) => {
            let settled = false
            let timer: ReturnType<typeof setTimeout> | undefined
            const queueWithHook = this.session.queue as unknown as {
                onMessageHandler?: ((message: string, mode: unknown) => void) | null
                setOnMessage?: (handler: ((message: string, mode: unknown) => void) | null) => void
            }
            const previousOnMessage = queueWithHook.onMessageHandler ?? null
            const finish = () => {
                if (settled) return
                settled = true
                if (timer !== undefined) {
                    clearTimeout(timer)
                }
                if (typeof queueWithHook.setOnMessage === 'function') {
                    queueWithHook.setOnMessage(previousOnMessage)
                }
                signal.removeEventListener('abort', finish)
                if (this.modelWaitWake === finish) {
                    this.modelWaitWake = null
                }
                resolve()
            }
            this.modelWaitWake = finish
            if (typeof queueWithHook.setOnMessage === 'function') {
                queueWithHook.setOnMessage((message, mode) => {
                    previousOnMessage?.(message, mode)
                    if (parseHermesModelSlashCommand(message) !== null) {
                        finish()
                    }
                })
            }
            if (ms !== null) {
                timer = setTimeout(finish, ms)
            }
            signal.addEventListener('abort', finish, { once: true })
        })
    }

    private recordAppliedModelRevision(revision: number | undefined): void {
        if (revision === undefined) return
        this.currentBackendModelRevision = this.currentBackendModelRevision === undefined
            ? revision
            : Math.max(this.currentBackendModelRevision, revision)
    }

    private resolveSessionModels(
        backend: ReturnType<typeof createHermesBackend>,
        acpSessionId: string,
        currentModelOverride?: string | null
    ): {
        availableModels: HermesModelSummary[]
        currentModelId: string | null
    } {
        const metadata = backend.getSessionModelsMetadata(acpSessionId)
        const rawCurrentModelId = currentModelOverride !== undefined
            ? (currentModelOverride ?? metadata?.currentModelId ?? null)
            : (metadata?.currentModelId ?? null)
        const configuredModels = resolveHermesConfigModels(
            this.opts.configPath,
            rawCurrentModelId,
            metadata?.availableModels
        )
        const availableModels = configuredModels ?? metadata?.availableModels ?? []
        const currentModelId = normalizeHermesCurrentModelId(
            rawCurrentModelId,
            availableModels,
            this.opts.configPath
        )
        return { availableModels, currentModelId }
    }

    async launch(): Promise<RemoteLauncherExitReason> {
        return this.start({ onExit: () => this.handleExitFromUi() })
    }

    async kill(): Promise<void> {
        if (!this.backend) return
        await this.runAbortUnderBarrier(() => this.handleAbort(true))
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(RemoteModeDisplay, {
            ...context,
            agentLabel: 'Hermes'
        })
    }

    protected async runMainLoop(): Promise<void> {
        const titleSync = createAcpSessionTitleSync(this.session.client)
        const { server: happyServer, mcpServers } = await buildHapiMcpBridge(this.session.client, {
            onChangeTitle: () => titleSync.markManualTitle(),
            skillLookup: { workingDirectory: this.session.path, flavor: 'hermes' }
        })
        this.happyServer = happyServer

        let backend = createHermesBackend()
        this.backend = backend
        this.attachBackendListeners(backend, titleSync)

        // Register catalog RPC before initialize() so a picker opened during
        // startup parks on readiness instead of hitting an unregistered-method error.
        let markReady!: (acpSessionId: string) => void
        let markFailed!: (error: unknown) => void
        const ready = new Promise<string>((resolve, reject) => {
            markReady = resolve
            markFailed = reject
        })
        void ready.catch(() => {})
        this.session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ListHermesModels, async () => {
            let acpSessionId: string
            try {
                acpSessionId = await ready
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                return { success: false, error: `Hermes session is not available: ${message}` }
            }
            const activeBackend = this.backend ?? backend
            const { availableModels, currentModelId } = this.resolveSessionModels(
                activeBackend,
                acpSessionId,
                this.currentBackendModel
            )
            if (availableModels.length === 0) {
                return { success: false, error: 'Hermes model metadata is not available' }
            }
            return {
                success: true,
                availableModels,
                currentModelId
            }
        })

        const acpMcpServers = toAcpMcpServers(mcpServers)
        let acpSessionId: string
        try {
            await backend.initialize()

            const resumeSessionId = this.session.sessionId
            if (resumeSessionId) {
                try {
                    acpSessionId = await this.loadHermesSession(backend, resumeSessionId, acpMcpServers)
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    logger.warn('[hermes-acp] loadSession failed', error)
                    this.session.sendSessionEvent({
                        type: 'message',
                        message: `Hermes resume failed: ${message}`
                    })
                    this.messageBuffer.addMessage(`Hermes resume failed: ${message}`, 'status')
                    throw error
                }
            } else {
                acpSessionId = await backend.newSession({
                    cwd: this.session.path,
                    mcpServers: acpMcpServers
                })
            }
            this.session.onSessionFound(acpSessionId)
        } catch (error) {
            markFailed(error)
            throw error
        }

        // Resolve the initial model through the provider-qualified catalog so resetting
        // to Default later preserves any named custom provider identity.
        const discoveredModel = this.resolveSessionModels(backend, acpSessionId).currentModelId
        const initialRevision = this.opts.initialModelRevision ?? this.opts.getModelPreference?.()?.revision
        this.initialBackendModel = discoveredModel
        this.currentBackendModel = discoveredModel
        this.currentBackendModelRevision = initialRevision

        // Register ACP approval and abort handling, then emit native readiness before
        // awaiting any startup model restore. Reopening from web/native session lists
        // waits on session-ready before opening the chat view where the user can answer
        // a guarded model-switch confirmation; prompt dispatch remains gated below.
        this.permissionHandler = this.createPermissionHandler(backend)
        this.setupAbortHandlers(this.session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            onSwitch: () => this.handleExitFromUi()
        }, () => this.abortController.abort(), () => {
            if (this.abortController.signal.aborted) {
                this.abortController = new AbortController()
            }
        })
        markReady(acpSessionId)
        if (typeof this.session.client.emitSessionReady === 'function') {
            this.session.client.emitSessionReady()
        }

        if (this.opts.model && this.opts.model !== discoveredModel) {
            try {
                await backend.setModel(acpSessionId, this.opts.model, { flavor: 'hermes' })
                this.currentBackendModel = this.opts.model
            } catch (err) {
                if (this.shouldExit) return
                const message = err instanceof Error ? err.message : String(err)
                const settled = isDeclinedModelSwitchError(err)
                logger.debug('[hermes-acp] initial setModel failed', err)
                this.failedModelSwitch = {
                    requestedModel: this.opts.model,
                    revision: initialRevision,
                    settled,
                    lastMessage: message,
                    notifiedBatchKey: null,
                    delayMs: this.initialModelRetryDelayMs
                }
                const notice = settled
                    ? `Hermes model switch to ${this.opts.model} was cancelled. Choose a usable model before sending prompts: ${message}`
                    : `Hermes model switch to ${this.opts.model} failed. Choose a usable model before sending prompts: ${message}`
                this.session.sendSessionEvent({ type: 'message', message: notice })
                this.messageBuffer.addMessage(notice, 'status')
            }
        }
        if (this.failedModelSwitch === null) {
            this.opts.onConfigDiscovered?.(this.currentBackendModel, initialRevision)
        }
        if (this.currentBackendModel) {
            this.messageBuffer.addMessage(`[MODEL:${this.currentBackendModel}]`, 'system')
        }

        let permissionRetryDelay = 1000
        let consecutiveReconnects = 0
        const recoverFromClosedTransport = async (
            cause: unknown,
            uncommittedBatch?: DeferredHermesBatch
        ): Promise<ReturnType<typeof createHermesBackend>> => {
            if (consecutiveReconnects < 1) {
                consecutiveReconnects += 1
                try {
                    return await this.reconnectBackend(acpSessionId, acpMcpServers, titleSync)
                } catch (reconnectError) {
                    if (uncommittedBatch) {
                        this.session.queue.releaseBatch(uncommittedBatch)
                    }
                    const message = reconnectError instanceof Error ? reconnectError.message : String(reconnectError)
                    logger.warn('[hermes-acp] transport reconnect failed', { message })
                    this.session.sendSessionEvent({
                        type: 'message',
                        message: `Hermes transport closed: ${message}`
                    })
                    this.messageBuffer.addMessage(`Hermes transport closed: ${message}`, 'status')
                    throw reconnectError
                }
            }
            if (uncommittedBatch) {
                this.session.queue.releaseBatch(uncommittedBatch)
            }
            const message = cause instanceof Error ? cause.message : String(cause)
            logger.warn('[hermes-acp] transport closed repeatedly', { message })
            this.session.sendSessionEvent({
                type: 'message',
                message: `Hermes transport closed: ${message}`
            })
            this.messageBuffer.addMessage(`Hermes transport closed: ${message}`, 'status')
            throw cause instanceof Error ? cause : new Error(message)
        }

        while (!this.shouldExit) {
            await this.waitForAbortBarrier()
            if (this.shouldExit) break
            const signal = this.abortController.signal
            this.promoteRecoveryModelSlashCommand()
            const batch = await this.session.queue.waitForDeferredBatch(signal)
            if (!batch) {
                if (signal.aborted && !this.shouldExit) continue
                break
            }

            if (typeof (backend as { isTransportAlive?: () => boolean }).isTransportAlive === 'function'
                && !(backend as { isTransportAlive: () => boolean }).isTransportAlive()) {
                if (this.shouldExit || this.session.queue.isClosed()) {
                    this.session.queue.releaseBatch(batch)
                    break
                }
                backend = await recoverFromClosedTransport(new Error('ACP transport is closed'), batch)
                this.session.queue.unshiftBatch(batch)
                continue
            }

            try {
                await this.syncAcpPermissionMode(backend, acpSessionId, batch.mode.permissionMode)
                permissionRetryDelay = 1000
            } catch (error) {
                if (this.shouldExit || this.session.queue.isClosed()) {
                    this.session.queue.releaseBatch(batch)
                    break
                }
                if (isClosedTransportError(backend, error)) {
                    backend = await recoverFromClosedTransport(error, batch)
                    permissionRetryDelay = 1000
                    this.session.queue.unshiftBatch(batch)
                    continue
                }
                this.session.queue.unshiftBatch(batch)
                if (permissionRetryDelay === 1000) this.session.sendSessionEvent({
                    type: 'message', message: `Hermes permission change failed. Prompt remains queued for retry or cancellation: ${error}`
                })
                await delay(permissionRetryDelay, undefined, { signal }).catch(() => {})
                permissionRetryDelay = Math.min(permissionRetryDelay * 2, 10000)
                continue
            }

            if (this.shouldExit) {
                this.session.queue.releaseBatch(batch)
                break
            }
            if (signal.aborted) {
                await this.waitForAbortBarrier()
                if (this.shouldExit || this.session.queue.isClosed()) {
                    this.session.queue.releaseBatch(batch)
                    break
                }
                this.session.queue.unshiftBatch(batch)
                continue
            }

            const turnPermissionMode = batch.mode.permissionMode
                ?? (this.session.getPermissionMode() as HermesPermissionMode | undefined)

            const slashModelTarget = parseHermesModelSlashCommand(batch.message)
            if (slashModelTarget !== null) {
                this.activeTurnPermissionMode = turnPermissionMode
                try {
                    await backend.setModel(acpSessionId, slashModelTarget, { flavor: 'hermes' })
                } catch (err) {
                    this.activeTurnPermissionMode = undefined
                    if (this.shouldExit) {
                        this.session.queue.releaseBatch(batch)
                        break
                    }
                    if (signal.aborted) {
                        await this.waitForAbortBarrier()
                        if (this.shouldExit || this.session.queue.isClosed()) {
                            this.session.queue.releaseBatch(batch)
                            break
                        }
                        this.session.queue.unshiftBatch(batch)
                        continue
                    }
                    if (isClosedTransportError(backend, err)) {
                        if (this.shouldExit || this.session.queue.isClosed()) {
                            this.session.queue.releaseBatch(batch)
                            break
                        }
                        backend = await recoverFromClosedTransport(err, batch)
                        this.session.queue.unshiftBatch(batch)
                        continue
                    }
                    const message = err instanceof Error ? err.message : String(err)
                    logger.warn('[hermes-acp] /model switch failed', { message })
                    this.session.queue.commitBatch(batch)
                    this.messageBuffer.addMessage(batch.message, 'user')
                    this.session.sendSessionEvent({
                        type: 'message',
                        message: `Hermes model switch failed: ${message}`
                    })
                    this.messageBuffer.addMessage(`Hermes model switch failed: ${message}`, 'status')
                    if (this.session.queue.size() === 0 && !this.shouldExit) {
                        this.session.sendSessionEvent({ type: 'ready' })
                    }
                    continue
                }
                this.activeTurnPermissionMode = undefined

                if (signal.aborted) {
                    await this.waitForAbortBarrier()
                    if (this.shouldExit || this.session.queue.isClosed()) {
                        this.session.queue.releaseBatch(batch)
                        break
                    }
                    this.session.queue.unshiftBatch(batch)
                    continue
                }

                const recoveredFailure = this.failedModelSwitch
                consecutiveReconnects = 0
                this.failedModelSwitch = null
                this.session.queue.commitBatch(batch)
                this.currentBackendModel = slashModelTarget
                if (recoveredFailure !== null) {
                    for (const item of this.session.queue.queue) {
                        if (
                            item.mode.model === recoveredFailure.requestedModel
                            && item.mode.modelRevision === recoveredFailure.revision
                        ) {
                            item.mode = {
                                ...item.mode,
                                model: slashModelTarget
                            }
                            item.modeHash = this.session.queue.modeHasher(item.mode)
                        }
                    }
                }
                this.opts.onModelChanged?.(slashModelTarget, batch.mode.modelRevision)
                this.recordAppliedModelRevision(batch.mode.modelRevision)
                if (batch.mode.modelRevision !== undefined) {
                    this.slashOverridePickerRevision = this.slashOverridePickerRevision === undefined
                        ? batch.mode.modelRevision
                        : Math.max(this.slashOverridePickerRevision, batch.mode.modelRevision)
                }
                this.messageBuffer.addMessage(batch.message, 'user')
                this.messageBuffer.addMessage(`[MODEL:${slashModelTarget}]`, 'system')
                this.handleAgentMessage({ type: 'text', text: `Switched model to ${slashModelTarget}` })
                if (this.session.queue.size() === 0 && !this.shouldExit) {
                    this.session.sendSessionEvent({ type: 'ready' })
                }
                continue
            }

            let requestedModel = batch.mode.model
            let effectiveModelRevision = batch.mode.modelRevision
            let bypassStaleCheck = false

            if (this.failedModelSwitch !== null) {
                const failure = this.failedModelSwitch
                const livePref = this.opts.getModelPreference?.()
                const prefMovedOn = livePref !== undefined && (
                    failure.revision === undefined
                        ? livePref.model !== failure.requestedModel && livePref.revision > 0
                        : livePref.revision !== failure.revision
                )
                const batchMovedOn = effectiveModelRevision !== undefined
                    && failure.revision !== undefined
                    && effectiveModelRevision > failure.revision

                if (prefMovedOn || batchMovedOn) {
                    if (
                        livePref !== undefined
                        && (effectiveModelRevision === undefined || livePref.revision > effectiveModelRevision)
                    ) {
                        requestedModel = livePref.model
                        effectiveModelRevision = livePref.revision
                    }
                    this.failedModelSwitch = null
                } else {
                    requestedModel = failure.requestedModel
                    effectiveModelRevision = failure.revision
                    bypassStaleCheck = true
                }
            }

            const batchKey = computeBatchNotificationKey(batch)
            const holdPromptOnFailedModel = async (
                requested: string | null,
                label: string,
                err: unknown,
                settledOverride?: boolean
            ): Promise<'break' | 'continue'> => {
                const message = err instanceof Error ? err.message : String(err)
                const prev = this.failedModelSwitch
                const sameFailure = prev !== null
                    && prev.requestedModel === requested
                    && prev.revision === effectiveModelRevision
                const settled = settledOverride ?? (Boolean(sameFailure && prev?.settled) || isDeclinedModelSwitchError(err))
                const alreadyNotified = sameFailure && prev?.notifiedBatchKey === batchKey
                const waitMs = settled
                    ? null
                    : (sameFailure ? prev!.delayMs : this.initialModelRetryDelayMs)

                this.failedModelSwitch = {
                    requestedModel: requested,
                    revision: effectiveModelRevision,
                    settled,
                    lastMessage: message,
                    notifiedBatchKey: batchKey,
                    delayMs: waitMs === null
                        ? this.initialModelRetryDelayMs
                        : Math.min(waitMs * 2, MAX_MODEL_RETRY_DELAY_MS)
                }

                if (!alreadyNotified) {
                    const verb = settled && isDeclinedModelSwitchError(err) ? 'was cancelled' : 'failed'
                    const notice = requested === null
                        ? `Hermes model reset to Default (${label}) ${verb}. Prompt remains queued — choose a usable model or cancel it: ${message}`
                        : `Hermes model switch to ${label} ${verb}. Prompt remains queued — choose a usable model or cancel it: ${message}`
                    this.session.sendSessionEvent({ type: 'message', message: notice })
                    this.messageBuffer.addMessage(notice, 'status')
                }

                if (this.shouldExit || this.session.queue.isClosed()) {
                    this.session.queue.releaseBatch(batch)
                    return 'break'
                }
                this.session.queue.unshiftBatch({
                    ...batch,
                    mode: {
                        ...batch.mode,
                        model: requested,
                        modelRevision: effectiveModelRevision
                    }
                })
                await this.waitForModelWake(waitMs, signal)
                return 'continue'
            }

            const recoveringFailedSwitch = this.failedModelSwitch !== null
            const markModelSwitchResolved = (resolvedPreferenceModel: string | null) => {
                this.recordAppliedModelRevision(effectiveModelRevision)
                if (recoveringFailedSwitch) {
                    this.opts.onModelChanged?.(resolvedPreferenceModel, effectiveModelRevision)
                }
                this.failedModelSwitch = null
            }

            if (this.failedModelSwitch?.settled) {
                const settledLabel = requestedModel === null
                    ? (this.initialBackendModel ?? 'Default')
                    : (requestedModel ?? 'Default')
                const action = await holdPromptOnFailedModel(
                    requestedModel ?? null,
                    settledLabel,
                    new Error(this.failedModelSwitch.lastMessage),
                    true
                )
                if (action === 'break') break
                continue
            }

            const isStaleBatchModel = !bypassStaleCheck && effectiveModelRevision !== undefined && (
                (this.currentBackendModelRevision !== undefined && effectiveModelRevision < this.currentBackendModelRevision)
                || (this.slashOverridePickerRevision !== undefined && effectiveModelRevision <= this.slashOverridePickerRevision)
            )
            if (!isStaleBatchModel) {
                if (requestedModel === null) {
                    if (!this.initialBackendModel && this.currentBackendModel !== null) {
                        const action = await holdPromptOnFailedModel(
                            null,
                            'Default',
                            new Error('Hermes did not report an initial default model'),
                            true
                        )
                        if (action === 'break') break
                        continue
                    }
                    if (this.initialBackendModel && this.initialBackendModel !== this.currentBackendModel) {
                        this.activeTurnPermissionMode = turnPermissionMode
                        try {
                            await backend.setModel(acpSessionId, this.initialBackendModel, { flavor: 'hermes' })
                            this.currentBackendModel = this.initialBackendModel
                            markModelSwitchResolved(null)
                            this.messageBuffer.addMessage(`[MODEL:${this.initialBackendModel}]`, 'system')
                        } catch (err) {
                            this.activeTurnPermissionMode = undefined
                            if (this.shouldExit) {
                                this.session.queue.releaseBatch(batch)
                                break
                            }
                            if (signal.aborted) {
                                await this.waitForAbortBarrier()
                                if (this.shouldExit || this.session.queue.isClosed()) {
                                    this.session.queue.releaseBatch(batch)
                                    break
                                }
                                this.session.queue.unshiftBatch(batch)
                                continue
                            }
                            if (isClosedTransportError(backend, err)) {
                                if (this.shouldExit || this.session.queue.isClosed()) {
                                    this.session.queue.releaseBatch(batch)
                                    break
                                }
                                backend = await recoverFromClosedTransport(err, batch)
                                this.session.queue.unshiftBatch(batch)
                                continue
                            }
                            logger.debug('[hermes-acp] reset setModel failed', err)
                            const action = await holdPromptOnFailedModel(null, this.initialBackendModel, err)
                            if (action === 'break') break
                            continue
                        } finally {
                            this.activeTurnPermissionMode = undefined
                        }
                    } else {
                        markModelSwitchResolved(null)
                    }
                } else if (requestedModel && requestedModel !== this.currentBackendModel) {
                    this.activeTurnPermissionMode = turnPermissionMode
                    try {
                        await backend.setModel(acpSessionId, requestedModel, { flavor: 'hermes' })
                        this.currentBackendModel = requestedModel
                        markModelSwitchResolved(requestedModel)
                        this.messageBuffer.addMessage(`[MODEL:${requestedModel}]`, 'system')
                    } catch (err) {
                        this.activeTurnPermissionMode = undefined
                        if (this.shouldExit) {
                            this.session.queue.releaseBatch(batch)
                            break
                        }
                        if (signal.aborted) {
                            await this.waitForAbortBarrier()
                            if (this.shouldExit || this.session.queue.isClosed()) {
                                this.session.queue.releaseBatch(batch)
                                break
                            }
                            this.session.queue.unshiftBatch(batch)
                            continue
                        }
                        if (isClosedTransportError(backend, err)) {
                            if (this.shouldExit || this.session.queue.isClosed()) {
                                this.session.queue.releaseBatch(batch)
                                break
                            }
                            backend = await recoverFromClosedTransport(err, batch)
                            this.session.queue.unshiftBatch(batch)
                            continue
                        }
                        logger.debug('[hermes-acp] setModel failed', err)
                        const action = await holdPromptOnFailedModel(requestedModel, requestedModel, err)
                        if (action === 'break') break
                        continue
                    } finally {
                        this.activeTurnPermissionMode = undefined
                    }
                } else {
                    markModelSwitchResolved(requestedModel ?? null)
                }
            } else {
                this.failedModelSwitch = null
            }

            if (this.shouldExit) {
                this.session.queue.releaseBatch(batch)
                break
            }
            if (signal.aborted) {
                await this.waitForAbortBarrier()
                if (this.shouldExit || this.session.queue.isClosed()) {
                    this.session.queue.releaseBatch(batch)
                    break
                }
                this.session.queue.unshiftBatch(batch)
                continue
            }

            const availableCommands = (backend as {
                getAvailableCommands?: (sessionId?: string | null) => ReadonlyArray<{ name: string }>
            }).getAvailableCommands?.(acpSessionId)
            const promptText = batch.isolate
                ? normalizeHermesCompressionSlashCommand(batch.message, availableCommands)
                : batch.message
            const prompt: PromptContent[] = [{ type: 'text', text: promptText }]
            let batchDispatched = false
            const markDispatched = () => {
                if (batchDispatched) return
                batchDispatched = true
                consecutiveReconnects = 0
                this.session.queue.commitBatch(batch)
                this.session.onThinkingChange(true)
                this.messageBuffer.addMessage(batch.message, 'user')
            }
            let promptClosedTransportError: unknown = null
            this.activeTurnPermissionMode = turnPermissionMode
            try {
                const isAlive = () =>
                    typeof (backend as { isTransportAlive?: () => boolean }).isTransportAlive !== 'function'
                    || (backend as { isTransportAlive: () => boolean }).isTransportAlive()
                const sent = await backend.prompt(
                    acpSessionId,
                    prompt,
                    (message) => {
                        markDispatched()
                        this.handleAgentMessage(message)
                    },
                    {
                        shouldSend: () => !this.shouldExit && !signal.aborted && isAlive(),
                        timing: {
                            onSent: markDispatched
                        }
                    }
                )
                if (sent === false) {
                    await this.waitForAbortBarrier()
                    if (this.shouldExit || this.session.queue.isClosed()) {
                        this.session.queue.releaseBatch(batch)
                        break
                    }
                    if (!signal.aborted && !isAlive()) {
                        promptClosedTransportError = new Error('ACP transport is closed')
                    } else {
                        this.session.queue.unshiftBatch(batch)
                        continue
                    }
                } else {
                    markDispatched()
                }
            } catch (error) {
                if (isClosedTransportError(backend, error)) {
                    promptClosedTransportError = error
                } else {
                    markDispatched()
                    const message = error instanceof Error ? error.message : String(error)
                    logger.warn('[hermes-acp] prompt failed', { message })
                    this.session.sendSessionEvent({ type: 'message', message: `Hermes prompt failed: ${message}` })
                    this.messageBuffer.addMessage(`Hermes prompt failed: ${message}`, 'status')
                }
            } finally {
                this.activeTurnPermissionMode = undefined
                if (batchDispatched) {
                    this.session.onThinkingChange(false)
                    await this.permissionHandler?.cancelAll('Prompt finished')
                }
            }

            if (promptClosedTransportError !== null) {
                if (this.shouldExit || this.session.queue.isClosed()) {
                    if (!batchDispatched) {
                        this.session.queue.releaseBatch(batch)
                    }
                    break
                }
                if (!batchDispatched) {
                    backend = await recoverFromClosedTransport(promptClosedTransportError, batch)
                    this.session.queue.unshiftBatch(batch)
                    continue
                }
                const message = promptClosedTransportError instanceof Error
                    ? promptClosedTransportError.message
                    : String(promptClosedTransportError)
                logger.warn('[hermes-acp] prompt transport failed after dispatch', { message })
                this.session.sendSessionEvent({ type: 'message', message: `Hermes prompt failed: ${message}` })
                this.messageBuffer.addMessage(`Hermes prompt failed: ${message}`, 'status')
                backend = await recoverFromClosedTransport(promptClosedTransportError)
            }

            if (this.session.queue.size() === 0 && !this.shouldExit) {
                this.session.sendSessionEvent({ type: 'ready' })
            }
        }
    }

    private attachBackendListeners(
        backend: ReturnType<typeof createHermesBackend>,
        titleSync: ReturnType<typeof createAcpSessionTitleSync>
    ): void {
        registerAcpSessionTitleSync(backend, this.session.client, titleSync)
        backend.onStderrError((error) => {
            logger.debug('[hermes-acp] stderr error', error)
            this.session.sendSessionEvent({ type: 'message', message: error.message })
            this.messageBuffer.addMessage(error.message, 'status')
        })
    }

    private async loadHermesSession(
        backend: ReturnType<typeof createHermesBackend>,
        sessionId: string,
        acpMcpServers: McpServerStdio[]
    ): Promise<string> {
        const loadedSessionId = await backend.loadSession({
            sessionId,
            cwd: this.session.path,
            mcpServers: acpMcpServers,
            validateResponse: (response) => validateHermesLoadSessionResponse(response, sessionId)
        })
        if (loadedSessionId !== sessionId) {
            throw new Error(`Hermes resumed unexpected session ${loadedSessionId} instead of ${sessionId}`)
        }
        return loadedSessionId
    }

    private async reconnectBackend(
        acpSessionId: string,
        acpMcpServers: McpServerStdio[],
        titleSync: ReturnType<typeof createAcpSessionTitleSync>
    ): Promise<ReturnType<typeof createHermesBackend>> {
        this.activeTurnPermissionMode = undefined
        await this.permissionHandler?.cancelAll('Transport closed')
        this.permissionHandler = null
        await this.backend?.disconnect().catch(() => {})
        this.backend = null
        this.currentBackendAcpMode = null

        const nextBackend = createHermesBackend()
        this.backend = nextBackend
        this.attachBackendListeners(nextBackend, titleSync)
        await nextBackend.initialize()
        await this.loadHermesSession(nextBackend, acpSessionId, acpMcpServers)
        const discoveredModel = this.resolveSessionModels(nextBackend, acpSessionId).currentModelId
        const priorFailure = this.failedModelSwitch
        const desiredModel = priorFailure !== null
            ? (priorFailure.requestedModel ?? this.initialBackendModel)
            : this.currentBackendModel
        const desiredRevision = priorFailure !== null
            ? priorFailure.revision
            : this.currentBackendModelRevision
        this.currentBackendModel = discoveredModel
        this.permissionHandler = this.createPermissionHandler(nextBackend)
        if (priorFailure?.settled) {
            // Keep a user-settled rejection intact across reconnect without re-prompting.
            return nextBackend
        }
        if (desiredModel && desiredModel !== discoveredModel) {
            try {
                await nextBackend.setModel(acpSessionId, desiredModel, { flavor: 'hermes' })
                this.currentBackendModel = desiredModel
                if (priorFailure !== null) {
                    this.recordAppliedModelRevision(desiredRevision)
                    this.opts.onModelChanged?.(priorFailure.requestedModel, desiredRevision)
                    this.failedModelSwitch = null
                }
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err)
                const settled = isDeclinedModelSwitchError(err)
                logger.debug('[hermes-acp] reconnect setModel failed', err)
                this.failedModelSwitch = {
                    requestedModel: priorFailure !== null ? priorFailure.requestedModel : desiredModel,
                    revision: desiredRevision,
                    settled,
                    lastMessage: message,
                    notifiedBatchKey: priorFailure?.notifiedBatchKey ?? null,
                    delayMs: this.initialModelRetryDelayMs
                }
                const notice = settled
                    ? `Hermes model restore to ${desiredModel} was cancelled after reconnect. Choose a usable model or cancel queued prompts: ${message}`
                    : `Hermes model restore to ${desiredModel} failed after reconnect. Choose a usable model or cancel queued prompts: ${message}`
                this.session.sendSessionEvent({ type: 'message', message: notice })
                this.messageBuffer.addMessage(notice, 'status')
            }
        } else if (priorFailure !== null && desiredModel === discoveredModel) {
            this.recordAppliedModelRevision(desiredRevision)
            this.opts.onModelChanged?.(priorFailure.requestedModel, desiredRevision)
            this.failedModelSwitch = null
        }
        return nextBackend
    }

    private getCurrentPermissionMode(): HermesPermissionMode | undefined {
        return this.activeTurnPermissionMode
            ?? (this.session.getPermissionMode() as HermesPermissionMode | undefined)
    }

    private createPermissionHandler(
        backend: ReturnType<typeof createHermesBackend>
    ): AcpPermissionHandler {
        return new AcpPermissionHandler(
            this.session.client,
            backend,
            () => {
                const mode = this.getCurrentPermissionMode()
                // Hermes runs accept_edits natively in safe-yolo; keep any remaining
                // ACP approval prompts interactive instead of auto-approving them.
                return mode === 'safe-yolo' ? 'default' : mode
            },
            {
                autoApproveOnce: true,
                requiresUser: (request) =>
                    this.getCurrentPermissionMode() === 'read-only'
                    && !isHermesReadOnlyAutoApprovable(request)
            }
        )
    }

    protected async cleanup(): Promise<void> {
        this.activeTurnPermissionMode = undefined
        this.wakeModelWait()
        this.clearAbortHandlers(this.session.client.rpcHandlerManager)
        await this.permissionHandler?.cancelAll('Session ended')
        this.permissionHandler = null
        await this.backend?.disconnect()
        this.backend = null
        this.happyServer?.stop()
        this.happyServer = null
    }

    private async syncAcpPermissionMode(
        backend: ReturnType<typeof createHermesBackend>,
        acpSessionId: string,
        permissionMode: HermesPermissionMode | undefined
    ): Promise<void> {
        const targetAcpMode = mapPermissionModeToHermesAcpMode(permissionMode)
        if (targetAcpMode === this.currentBackendAcpMode) return
        try {
            await backend.setMode(acpSessionId, targetAcpMode)
            this.currentBackendAcpMode = targetAcpMode
        } catch (err) {
            this.currentBackendAcpMode = null
            throw err
        }
    }

    private handleAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(message, this.currentBackendModel)
        if (converted) this.session.sendAgentMessage(converted)

        switch (message.type) {
            case 'text':
                if (message.live) break
                this.messageBuffer.addMessage(message.text, 'assistant')
                break
            case 'generated_image':
                this.messageBuffer.addMessage(`Generated image: ${message.fileName}`, 'assistant')
                break
            case 'error':
                this.messageBuffer.addMessage(message.message, 'status')
                break
            case 'turn_complete':
                this.messageBuffer.addMessage('Turn complete', 'status')
                break
            case 'usage':
            case 'reasoning':
            case 'tool_call':
            case 'tool_result':
            case 'plan':
            case 'round_summary':
                break
            default: {
                const _exhaustive: never = message
                return _exhaustive
            }
        }
    }

    private async handleAbort(terminal = false): Promise<void> {
        this.abortController.abort()
        this.abortController = new AbortController()
        this.wakeModelWait()
        if (this.backend && this.session.sessionId) {
            await this.backend.cancelPrompt(this.session.sessionId).catch((err) => {
                logger.debug('[hermes-acp] cancelPrompt failed during abort', err)
            })
        }
        await this.permissionHandler?.cancelAll('User aborted')
        this.session.sendSessionEvent({ type: 'message', message: 'Session aborted' })
        if (terminal) this.session.queue.reset()
        this.session.onThinkingChange(false)
        this.abortController.abort()
        this.abortController = new AbortController()
        this.wakeModelWait()
    }

    private handleExitFromUi(): void {
        void this.requestExit('exit', () => this.handleAbort(true))
    }
}
