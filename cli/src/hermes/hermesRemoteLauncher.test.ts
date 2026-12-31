import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol'
import { getBuiltinSlashCommands } from '@hapi/protocol/slashCommands'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { hashObject } from '@/utils/deterministicJson'
import { AcpEmptyLoadResultError, AcpSdkBackend } from '@/agent/backends/acp'
import { cleanupUploadDir, registerUploadHandlers } from '@/modules/common/handlers/uploads'
import type { RemoteLauncherTerminalHandlers } from '@/modules/common/remote/RemoteLauncherBase'
import { ACP_INDETERMINATE_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport'
import type { AgentMessage, PermissionRequest, PermissionResponse } from '@/agent/types'
import { createHermesBackend } from './utils/hermesBackend'
import { HermesRemoteLauncher } from './hermesRemoteLauncher'
import type { HermesSession } from './session'
import type { HermesMode, HermesPermissionMode } from './types'

const backendMockState = vi.hoisted(() => ({
    instances: [] as Array<ReturnType<typeof createFakeBackend>>
}))

function createFakeBackend() {
    let permissionHandler: ((request: PermissionRequest) => void) | null = null
    let availableCommandsListener: ((sessionId: string | null, commands: Array<{ name: string; description?: string }>) => void) | null = null
    let usageListener: ((msg: AgentMessage) => void) | null = null
    let alive = true
    const modelsBySession = new Map<string, {
        availableModels: Array<{ modelId: string; name?: string }>
        currentModelId: string | null
    }>()

    const backend = {
        initialize: vi.fn(async () => {}),
        newSession: vi.fn(async () => {
            modelsBySession.set('hermes-new-1', {
                availableModels: [
                    { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'anthropic/claude-sonnet-4' },
                    { modelId: 'openrouter:openai/gpt-5', name: 'openai/gpt-5' }
                ],
                currentModelId: 'openrouter:anthropic/claude-sonnet-4'
            })
            return 'hermes-new-1'
        }),
        loadSession: vi.fn(async (config: { sessionId: string }) => {
            modelsBySession.set(config.sessionId, {
                availableModels: [
                    { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'anthropic/claude-sonnet-4' }
                ],
                currentModelId: 'openrouter:anthropic/claude-sonnet-4'
            })
            return config.sessionId
        }),
        suppressUpdatesDuring: vi.fn(async <T>(fn: () => Promise<T>) => await fn()),
        setMode: vi.fn(async () => {}),
        sendExtensionRequest: vi.fn(async () => {}),
        setModel: vi.fn(async (sessionId: string, modelId: string) => {
            const existing = modelsBySession.get(sessionId)
            if (existing) {
                existing.currentModelId = modelId
            }
        }),
        prompt: vi.fn(async (...[_sessionId, _content, onUpdate, options]: Parameters<AcpSdkBackend['prompt']>) => {
            if (options?.shouldSend && !options.shouldSend()) return false
            options?.timing?.onSent?.()
            onUpdate({ type: 'text', text: 'Hello from Hermes' })
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' })
            return true
        }),
        cancelPrompt: vi.fn(async () => {}),
        waitForResponseComplete: vi.fn(async () => {}),
        disconnect: vi.fn(async () => { alive = false }),
        isTransportAlive: vi.fn(() => alive),
        supportsImagePrompts: vi.fn(() => true),
        refreshSessionInfo: vi.fn(async () => {}),
        getSessionModelsMetadata: vi.fn((sessionId: string) => modelsBySession.get(sessionId)),
        getAvailableCommands: vi.fn(() => [{ name: 'compact', description: 'Compress conversation context' }]),
        setAvailableCommandsUpdateListener: vi.fn((cb: typeof availableCommandsListener) => { availableCommandsListener = cb }),
        setUsageUpdateListener: vi.fn((cb: typeof usageListener) => { usageListener = cb }),
        setSessionInfoUpdateListener: vi.fn(),
        onStderrError: vi.fn(),
        onPermissionRequest: vi.fn((cb: typeof permissionHandler) => { permissionHandler = cb }),
        respondToPermission: vi.fn(async (_sid: string, _req: PermissionRequest, _res: PermissionResponse) => {}),
        hasLiveRequest: vi.fn(() => false),
        emitPermissionRequest: (request: PermissionRequest) => permissionHandler?.(request),
        emitCommands: (sessionId: string, commands: Array<{ name: string; description?: string }>) =>
            availableCommandsListener?.(sessionId, commands),
        emitUsage: (msg: AgentMessage) => usageListener?.(msg),
        markDead: () => { alive = false }
    }
    return backend
}

vi.mock('./utils/hermesBackend', () => ({
    createHermesBackend: vi.fn(() => {
        const instance = createFakeBackend()
        backendMockState.instances.push(instance)
        return instance
    })
}))

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: vi.fn(async () => ({
        server: { stop: vi.fn() },
        mcpServers: {
            hapi: { command: 'node', args: ['mcp.js'] }
        }
    }))
}))

function createFakeSession(opts: {
    sessionId?: string | null
    permissionMode?: HermesPermissionMode
} = {}) {
    const queue = new MessageQueue2<HermesMode>((mode) => hashObject(mode))
    const emitMessagesConsumed = vi.fn()
    queue.onBatchConsumed = emitMessagesConsumed
    const rpcHandlers = new Map<string, (params?: unknown) => Promise<unknown> | unknown>()
    let permissionMode: HermesPermissionMode = opts.permissionMode ?? 'default'
    let killHandler: (() => void | Promise<void>) | null = null
    let agentState: Record<string, unknown> = {}

    const session = {
        path: '/tmp/project',
        logPath: '/tmp/hermes.log',
        sessionId: opts.sessionId ?? null,
        queue,
        client: {
            sessionId: 'hapi-session-1',
            emitMessagesConsumed,
            emitSessionReady: vi.fn(),
            onReconnect: vi.fn(),
            setMessageDeliveryState: vi.fn(async (_ids: string[], _state: string, _claimId: string):
                Promise<{ ok: boolean; queuedLocalIds?: string[] } | null> => ({ ok: true })),
            emitMessagesNotDispatched: vi.fn(),
            emitSteerIndeterminate: vi.fn(),
            rpcHandlerManager: {
                registerHandler: vi.fn((method: string, handler: (params?: unknown) => Promise<unknown> | unknown) => {
                    rpcHandlers.set(method, handler)
                })
            },
            getMetadata: vi.fn(() => ({})),
            updateMetadata: vi.fn(),
            getAgentState: vi.fn(() => agentState),
            updateAgentState: vi.fn((updater: (state: Record<string, unknown>) => Record<string, unknown>) => {
                agentState = updater(agentState)
            })
        },
        getPermissionMode: vi.fn(() => permissionMode),
        setPermissionMode: vi.fn((next: HermesPermissionMode) => { permissionMode = next }),
        setModel: vi.fn(),
        onSessionFound: vi.fn((id: string) => { session.sessionId = id }),
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        setKillHandler: vi.fn((handler: () => void | Promise<void>) => { killHandler = handler }),
        kill: vi.fn(async () => { await killHandler?.() }),
        getRpcHandler: (method: string) => rpcHandlers.get(method),
        getAgentState: () => agentState
    }
    return session
}

function holdPrompt(backend: ReturnType<typeof createFakeBackend>) {
    const answer = Promise.withResolvers<boolean>()
    backend.prompt.mockImplementationOnce(async (_id, _content, _update, options) => {
        if (!options?.shouldSend?.()) return false
        options.timing?.onSent?.()
        return answer.promise
    })
    return answer
}

describe('HermesRemoteLauncher', () => {
    beforeEach(() => {
        backendMockState.instances = []
        vi.clearAllMocks()
    })

    it('initializes ACP, registers HAPI MCP bridge, serves ListHermesModels, and switches permission mode and model before prompt', async () => {
        const session = createFakeSession({ permissionMode: 'acceptEdits' })
        const onConfigDiscovered = vi.fn()
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession, {
            onConfigDiscovered
        })

        const runPromise = launcher.launch()
        await vi.waitFor(() => expect(backendMockState.instances.length).toBe(1))
        const backend = backendMockState.instances[0]
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledWith('hermes-new-1'))

        expect(backend.newSession).toHaveBeenCalledWith({
            cwd: '/tmp/project',
            mcpServers: [{ name: 'hapi', command: 'node', args: ['mcp.js'], env: [] }]
        })
        session.queue.push('edit', { permissionMode: 'acceptEdits' })
        await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce())
        expect(backend.setMode).toHaveBeenCalledWith('hermes-new-1', 'accept_edits')
        expect(onConfigDiscovered).toHaveBeenCalledWith('openrouter:anthropic/claude-sonnet-4')

        const listModels = session.getRpcHandler(RPC_METHODS.ListHermesModels)
        expect(listModels).toBeDefined()
        await expect(listModels!()).resolves.toEqual({
            success: true,
            availableModels: [
                { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'anthropic/claude-sonnet-4' },
                { modelId: 'openrouter:openai/gpt-5', name: 'openai/gpt-5' }
            ],
            currentModelId: 'openrouter:anthropic/claude-sonnet-4'
        })

        session.setPermissionMode('yolo')
        session.queue.push('hi hermes', {
            permissionMode: 'yolo',
            model: 'openrouter:openai/gpt-5'
        })

        await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledTimes(2))
        expect(backend.setMode).toHaveBeenCalledWith('hermes-new-1', 'dont_ask')
        expect(backend.setModel).toHaveBeenCalledWith('hermes-new-1', 'openrouter:openai/gpt-5', { flavor: 'hermes' })
        expect(session.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'message',
            message: 'Hello from Hermes'
        }))

        await session.kill()
        await expect(runPromise).resolves.toBe('exit')
        expect(backend.disconnect).toHaveBeenCalled()
    })

    it('keeps the native conversation on a transient load failure', async () => {
        const backend = createFakeBackend()
        backend.loadSession.mockRejectedValueOnce(new Error('session/load timed out'))
        vi.mocked(createHermesBackend).mockReturnValueOnce(backend as never)
        const session = createFakeSession({ sessionId: 'old-id' })
        await expect(new HermesRemoteLauncher(session as unknown as HermesSession).launch()).rejects.toThrow('session/load timed out')
        expect(session.client.emitSessionReady).not.toHaveBeenCalled()
        expect(backend.newSession).not.toHaveBeenCalled()
        expect(session.sessionId).toBe('old-id')
    })

    it('omits steer from both the fallback and negotiated Hermes commands', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            const list = session.getRpcHandler(RPC_METHODS.ListSlashCommands)!
            backend.emitCommands('hermes-new-1', [{ name: 'tools' }])
            expect(await list()).toMatchObject({ commands: [{ name: 'tools' }] })
            backend.emitCommands('hermes-new-1', [{ name: 'steer' }, { name: 'live' }])
            expect(await list()).toMatchObject({ commands: [{ name: 'live' }] })
            expect(getBuiltinSlashCommands('hermes').map(command => command.name)).not.toContain('steer')
            const update = session.client.updateMetadata.mock.calls.at(-1)![0]
            const live = update({})
            expect(live.slashCommands).toEqual(['live'])
            expect(live.hermesCatalogRevision).toBeTruthy()
            session.client.updateMetadata.mockClear()
            backend.emitCommands('hermes-new-1', [{ name: 'live' }])
            expect(session.client.updateMetadata).not.toHaveBeenCalled()
            backend.emitCommands('hermes-new-1', [])
            expect(await list()).toEqual({ success: true, commands: [] })
            const cleared = session.client.updateMetadata.mock.calls[0][0](live)
            expect(cleared.slashCommands).toEqual([])
            expect(cleared.hermesCatalogRevision).not.toBe(live.hermesCatalogRevision)
        } finally {
            await session.kill()
            await running
        }
    })

    it('invalidates the old catalog before the replacement child finishes initializing', async () => {
        const session = createFakeSession()
        const initializing = Promise.withResolvers<void>()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const previous = backendMockState.instances[0]
            previous.emitCommands('hermes-new-1', [{ name: 'old-only' }])
            const live = session.client.updateMetadata.mock.calls.at(-1)![0]({})
            previous.markDead()
            const replacement = createFakeBackend()
            replacement.initialize.mockReturnValueOnce(initializing.promise)
            replacement.getAvailableCommands.mockReturnValue([])
            vi.mocked(createHermesBackend).mockReturnValueOnce(replacement as never)
            session.queue.push('next', { permissionMode: 'default' }, 'next')
            await vi.waitFor(() => expect(replacement.initialize).toHaveBeenCalledOnce())
            const recovering = session.client.updateMetadata.mock.calls.at(-1)![0](live)
            expect(recovering.slashCommands).toEqual([])
            expect(recovering.hermesCatalogRevision).toBeTruthy()
            expect(recovering.hermesCatalogRevision).not.toBe(live.hermesCatalogRevision)
            initializing.resolve()
            await vi.waitFor(() => expect(replacement.prompt).toHaveBeenCalledOnce())
            const list = session.getRpcHandler(RPC_METHODS.ListSlashCommands)!
            const result = await list() as { commands: { name: string }[] }
            expect(result.commands.map(command => command.name)).toContain('help')
            expect(result.commands.map(command => command.name)).not.toContain('old-only')
            previous.emitCommands('hermes-new-1', [{ name: 'late' }])
            const update = session.client.updateMetadata.mock.calls.at(-1)![0]
            expect(update({ slashCommands: ['old-only'] }).slashCommands).toEqual([])
            replacement.emitCommands('hermes-new-1', [{ name: 'new-only' }])
            expect(await list()).toMatchObject({ commands: expect.arrayContaining([expect.objectContaining({ name: 'new-only' })]) })
        } finally {
            initializing.resolve()
            await session.kill()
            await running
        }
    })

    it('uses the current permissions for a turn queued before a downgrade', async () => {
        const session = createFakeSession({ permissionMode: 'yolo' })
        session.queue.push('queued', { permissionMode: 'yolo' }, 'queued')
        session.setPermissionMode('default')
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['queued'], {
                claimId: session.client.setMessageDeliveryState.mock.calls[0][2]
            }))
            const backend = backendMockState.instances[0]
            expect(backend.setMode.mock.calls).toEqual([['hermes-new-1', 'default']])
        } finally {
            await session.kill()
            await running
        }
    })

    it('rechecks a downgrade at dispatch without losing or duplicating the queued prompt', async () => {
        const session = createFakeSession({ permissionMode: 'yolo' })
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            const sentModes: unknown[] = []
            session.client.setMessageDeliveryState.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce(null)
            backend.prompt.mockImplementation(async (_id, _content, _update, options) => {
                session.setPermissionMode('default')
                if (!options?.shouldSend?.()) return false
                sentModes.push(backend.setMode.mock.lastCall)
                options.timing?.onSent?.()
                return true
            })
            session.queue.push('queued', { permissionMode: 'yolo' }, 'queued')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['queued'], { claimId: expect.any(String) }), { timeout: 3000 })
            expect(sentModes).toEqual([['hermes-new-1', 'default']])
            expect(session.client.setMessageDeliveryState.mock.calls.map(call => call.slice(0, 2))).toEqual([
                [['queued'], 'dispatching'], [['queued'], 'queued'], [['queued'], 'queued'], [['queued'], 'dispatching']
            ])
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            await session.kill()
            await running
        }
    })

    it('holds the queued turn until Hermes accepts the downgrade from yolo', async () => {
        const session = createFakeSession({ permissionMode: 'yolo' })
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        session.queue.push('first', { permissionMode: 'yolo' }, 'first')
        await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['first'], { claimId: expect.any(String) }))
        const backend = backendMockState.instances[0]
        backend.setMode.mockRejectedValueOnce(new Error('mode rejected'))
        session.setPermissionMode('default')
        session.queue.push('second', { permissionMode: 'default' }, 'second')
        try {
            await vi.waitFor(() => expect(backend.setMode).toHaveBeenCalledWith('hermes-new-1', 'default'))
            expect(backend.prompt).toHaveBeenCalledTimes(1)
            expect(session.queue.pendingLocalIds()).toEqual(['second'])
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledTimes(1)
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledTimes(2), { timeout: 3000 })
            expect(backend.setMode).toHaveBeenCalledTimes(3)
            expect(session.client.emitMessagesConsumed).toHaveBeenLastCalledWith(['second'], { claimId: expect.any(String) })
        } finally {
            await session.kill()
            await running
        }
    })

    it('retries a failed reconnect without dropping or prematurely acknowledging the batch', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
        backendMockState.instances[0].markDead()
        const failed = createFakeBackend()
        failed.initialize.mockRejectedValueOnce(new Error('temporarily unavailable'))
        vi.mocked(createHermesBackend).mockReturnValueOnce(failed as never)
        session.queue.push('retry me', { permissionMode: 'default' }, 'queued')
        try {
            await vi.waitFor(() => expect(failed.disconnect).toHaveBeenCalledOnce())
            expect(session.queue.pendingLocalIds()).toEqual(['queued'])
            expect(session.client.emitMessagesConsumed).not.toHaveBeenCalled()
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['queued'], { claimId: expect.any(String) }), { timeout: 3000 })
            const recovered = backendMockState.instances[1]
            expect(recovered.loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'hermes-new-1' }), expect.anything())
            expect(recovered.prompt).toHaveBeenCalledOnce()
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce()
        } finally {
            await session.kill()
            await running
        }
    })

    it.each(['initialize', 'loadSession'] as const)('stops a stalled replacement %s and recovers the next message', async operation => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        const stalled = Promise.withResolvers<never>()
        try {
            await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
            backendMockState.instances[0].markDead()
            const replacement = createFakeBackend()
            replacement[operation].mockReturnValueOnce(stalled.promise)
            replacement.disconnect.mockImplementationOnce(async () => {
                replacement.markDead()
                stalled.reject(new Error('disconnected'))
            })
            vi.mocked(createHermesBackend).mockReturnValueOnce(replacement as never)
            session.queue.push('stop', { permissionMode: 'default' }, 'stopped')
            await vi.waitFor(() => expect(replacement[operation]).toHaveBeenCalledOnce())
            session.queue.push('later', { permissionMode: 'default' }, 'later')
            await session.getRpcHandler(RPC_METHODS.Abort)!()
            expect(replacement.disconnect).toHaveBeenCalledOnce()
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['later'], { claimId: expect.any(String) }))
            expect(session.client.emitMessagesNotDispatched).toHaveBeenCalledWith(['stopped'], 'cancel')
            expect(backendMockState.instances[1].loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'hermes-new-1' }), expect.anything())
        } finally {
            stalled.reject(new Error('test completed'))
            await session.kill()
            await running
        }
    })

    it.each(['exit', 'timeout'])('keeps the selected model and retries an unsent turn after a model switch %s', async failure => {
        const session = createFakeSession()
        const onModelRollback = vi.fn()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession, { onModelRollback }).launch()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.setModel.mockImplementationOnce(async () => {
                if (failure === 'timeout') throw Object.assign(new Error('timed out'), { [ACP_INDETERMINATE_SYMBOL]: true })
                backend.markDead()
                throw new Error('child exited')
            })
            session.queue.push('retry', { permissionMode: 'default', model: 'new' }, 'retry')
            await vi.waitFor(() => expect(backend.setModel).toHaveBeenCalledOnce())
            expect(onModelRollback).not.toHaveBeenCalled()
            expect(backend.prompt).not.toHaveBeenCalled()
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['retry'], { claimId: expect.any(String) }), { timeout: 3000 })
            const recovered = backendMockState.instances[1]
            expect(backend.disconnect).toHaveBeenCalledOnce()
            expect(recovered.setModel).toHaveBeenCalledWith('hermes-new-1', 'new', { flavor: 'hermes' })
            expect(recovered.prompt).toHaveBeenCalledOnce()
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce()
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            await session.kill()
            await running
        }
    })

    it('sends a complete upload set and holds the entire prompt if any upload is lost', async () => {
        const session = createFakeSession()
        const sessionId = `hermes-uploads-${Date.now()}`
        session.client.sessionId = sessionId
        const handlers = new Map<string, (payload: unknown) => Promise<{ path: string }>>()
        registerUploadHandlers({ registerHandler: handlers.set.bind(handlers) } as never)
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            const upload = async (filename: string, mimeType: string) => {
                const { path } = await handlers.get(RPC_METHODS.UploadFile)!({ sessionId, filename, mimeType, content: 'AQID' })
                return { path, mimeType, filename }
            }
            const image = await upload('image.png', 'image/png')
            const document = await upload('file.pdf', 'application/pdf')
            const mode: HermesMode = { permissionMode: 'default', attachments: [image, document] }
            session.queue.pushIsolated('inspect', mode, 'valid')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['valid'], { claimId: expect.any(String) }))
            const backend = backendMockState.instances[0]
            expect(backend.prompt.mock.calls[0][1]).toEqual([
                { type: 'text', text: `@${document.path}\n\ninspect` },
                { type: 'image', mimeType: 'image/png', data: 'AQID' }
            ])
            const missing = { ...document, path: `${document.path}.missing` }
            session.queue.pushIsolated('partial', { ...mode, attachments: [image, missing] }, 'partial')
            await vi.waitFor(() => expect(session.client.emitMessagesNotDispatched).toHaveBeenCalledWith(['partial'], 'hold'))
            await cleanupUploadDir(sessionId)
            session.queue.pushIsolated('/model new', { ...mode, attachments: [document] }, 'replayed')
            await vi.waitFor(() => expect(session.client.emitMessagesNotDispatched).toHaveBeenCalledWith(['replayed'], 'hold'))
            expect(backend.setModel).not.toHaveBeenCalled()
            expect(backend.prompt).toHaveBeenCalledOnce()
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce()
        } finally {
            await cleanupUploadDir(sessionId)
            await session.kill()
            await running
        }
    })

    it.each([
        { text: '', inline: true },
        { text: 'inspect this image', inline: true },
        { text: 'inspect this image', inline: false }
    ])('holds the whole message when an upload is unavailable ($text, inline=$inline)', async ({ text, inline }) => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.supportsImagePrompts.mockReturnValue(inline)
            const attachments = [{ path: 'unavailable.png', mimeType: 'image/png' }]
            session.queue.pushIsolated(text, { permissionMode: 'default', attachments }, 'image')
            await vi.waitFor(() => expect(session.client.emitMessagesNotDispatched).toHaveBeenCalledWith(['image'], 'hold'))
            expect(backend.prompt).not.toHaveBeenCalled()
            expect(session.client.setMessageDeliveryState).not.toHaveBeenCalled()
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'error', message: expect.stringContaining('Edit the queued message')
            })
            session.queue.push('next', { permissionMode: 'default' }, 'next')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['next'], { claimId: expect.any(String) }))
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce()
            expect(backend.prompt.mock.calls[0][1]).toEqual([{ type: 'text', text: 'next' }])
            expect(session.queue.cancelByLocalId('image')).toBe(false)
        } finally {
            await session.kill()
            await running
        }
    })

    it('switches /model through ACP and attributes the following queued turn to the new model', async () => {
        const session = createFakeSession()
        const onConfigDiscovered = vi.fn()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession, { onConfigDiscovered }).launch()
        const model = 'openrouter:openai/gpt-5'
        const mode = { permissionMode: 'default', model: 'openrouter:anthropic/claude-sonnet-4', modelRevision: 3 } as const
        try {
            session.queue.pushIsolated(`/model ${model}`, mode, 'switch')
            session.queue.push('next', mode, 'next')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['next'], { claimId: expect.any(String) }))
            const backend = backendMockState.instances[0]
            expect(backend.setModel).toHaveBeenCalledOnce()
            expect(backend.prompt).toHaveBeenCalledOnce()
            expect(backend.prompt.mock.calls[0][1]).toEqual([{ type: 'text', text: 'next' }])
            expect(session.client.emitMessagesConsumed.mock.calls).toEqual([
                [['switch'], { claimId: session.client.setMessageDeliveryState.mock.calls[0][2], maintenance: true }],
                [['next'], { claimId: session.client.setMessageDeliveryState.mock.calls[1][2] }]
            ])
            expect(session.onThinkingChange).toHaveBeenNthCalledWith(1, true)
            expect(onConfigDiscovered).toHaveBeenLastCalledWith(model, 3)
            await expect(session.getRpcHandler(RPC_METHODS.ListHermesModels)!()).resolves.toMatchObject({ currentModelId: model })
            backend.emitUsage({ type: 'usage', inputTokens: 1, outputTokens: 2 })
            expect(session.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'token_count', model }))
        } finally {
            await session.kill()
            await running
        }
    })

    it('reclaims a model command on the replacement child when the original dies during the Hub claim', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
            const original = backendMockState.instances[0]
            session.client.setMessageDeliveryState.mockImplementationOnce(async () => {
                original.markDead()
                return { ok: true }
            })
            session.queue.pushIsolated('/model new', { permissionMode: 'default' }, 'switch')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce(), { timeout: 3000 })
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['switch'], {
                claimId: session.client.setMessageDeliveryState.mock.calls[2][2], clearQueuedThinkingGrace: true
            })
            expect(session.onThinkingChange).toHaveBeenCalledWith(false)
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledBefore(session.onThinkingChange)
            expect(session.queue.hasQueuedOrInFlight('switch')).toBe(false)
            expect(original.setModel).not.toHaveBeenCalled()
            expect(backendMockState.instances[1].setModel).toHaveBeenCalledOnce()
            expect(session.client.setMessageDeliveryState.mock.calls.map(call => call[1])).toEqual(['dispatching', 'queued', 'dispatching'])
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            await session.kill()
            await running
        }
    })

    it('keeps a pending web model preference when Hermes rejects a /model command', async () => {
        const session = createFakeSession()
        const onModelRollback = vi.fn()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession, { onModelRollback }).launch()
        try {
            await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.setModel.mockRejectedValueOnce(new Error('unknown model'))
            const mode: HermesMode = { permissionMode: 'default', model: 'web', modelRevision: 1 }
            session.queue.pushIsolated('/model invalid', mode, 'switch')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['switch'], { claimId: expect.any(String), clearQueuedThinkingGrace: true }))
            expect(onModelRollback).not.toHaveBeenCalled()
            session.queue.push('next', mode, 'next')
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce())
            expect(backend.setModel.mock.calls.map(call => call[1])).toEqual(['invalid', 'web'])
        } finally {
            await session.kill()
            await running
        }
    })

    it('claims /model before switching and leaves an uncertain result for explicit resolution', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        const claim = Promise.withResolvers<{ ok: boolean } | null>()
        try {
            await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.setModel.mockRejectedValueOnce(Object.assign(new Error('timed out'), { [ACP_INDETERMINATE_SYMBOL]: true }))
            session.client.setMessageDeliveryState.mockReturnValueOnce(claim.promise)
            session.queue.pushIsolated('/model new', { permissionMode: 'default' }, 'switch')
            await vi.waitFor(() => expect(session.client.setMessageDeliveryState).toHaveBeenCalledWith(['switch'], 'dispatching', expect.any(String)))
            expect(backend.setModel).not.toHaveBeenCalled()
            claim.resolve({ ok: true })
            await vi.waitFor(() => expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['switch']))
            expect(session.client.emitMessagesConsumed).not.toHaveBeenCalled()
            expect(session.queue.pendingLocalIds()).toEqual([])
        } finally {
            claim.resolve(null)
            await session.kill()
            await running
        }
    })

    it.each(['confirmed', 'unknown'])('reconciles a %s /model result after Stop', async result => {
        const session = createFakeSession()
        const onConfigDiscovered = vi.fn()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession, { onConfigDiscovered }).launch()
        const switching = Promise.withResolvers<void>()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.setModel.mockReturnValueOnce(switching.promise)
            session.queue.pushIsolated('/model new', { permissionMode: 'default', modelRevision: 1 }, 'switch')
            await vi.waitFor(() => expect(backend.setModel).toHaveBeenCalledOnce())
            const stopping = session.getRpcHandler(RPC_METHODS.Abort)!()
            if (result === 'confirmed') {
                switching.resolve()
                await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['switch'], { claimId: expect.any(String), clearQueuedThinkingGrace: true }))
                expect(onConfigDiscovered).toHaveBeenLastCalledWith('new', 1)
            } else {
                switching.reject(Object.assign(new Error('timed out'), { [ACP_INDETERMINATE_SYMBOL]: true }))
                await vi.waitFor(() => expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['switch']))
                expect(session.client.emitMessagesConsumed).not.toHaveBeenCalled()
            }
            await stopping
            expect(session.client.emitMessagesNotDispatched).not.toHaveBeenCalled()
            expect(backend.prompt).not.toHaveBeenCalled()
        } finally {
            switching.resolve()
            await session.kill()
            await running
        }
    })

    it('settles a turn stopped during a model switch and dispatches only the next turn', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        const switching = Promise.withResolvers<void>()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.setModel.mockReturnValueOnce(switching.promise)
            session.queue.push('stop me', { permissionMode: 'default', model: 'new' }, 'stopped')
            await vi.waitFor(() => expect(backend.setModel).toHaveBeenCalledOnce())
            session.queue.push('later', { permissionMode: 'default', model: 'new' }, 'later')
            const stopping = session.getRpcHandler(RPC_METHODS.Abort)!()
            switching.resolve()
            await stopping
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalled())
            expect(backend.prompt.mock.calls.map(call => call[1])).toEqual([[{ type: 'text', text: 'later' }]])
            expect(session.client.emitMessagesNotDispatched).toHaveBeenCalledWith(['stopped'], 'cancel')
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['later'], { claimId: expect.any(String) })
        } finally {
            switching.resolve()
            await session.kill()
            await running
        }
    })

    it('honors Stop during the ACP update drain and dispatches only the next turn', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
        const backend = backendMockState.instances[0]
        const acp = new AcpSdkBackend({ command: 'hermes', toolCallLifetimeStore: null })
        const drain = Promise.withResolvers<void>()
        const dispatch = Promise.withResolvers<void>()
        const response = Promise.withResolvers<{ stopReason: string }>()
        const sendRequestWithDispatch = vi.fn(() => ({ dispatched: dispatch.promise, completed: response.promise }))
        Object.assign(acp, { sessionUpdateQueue: drain.promise, transport: { sendRequestWithDispatch } })
        backend.prompt.mockImplementation(acp.prompt.bind(acp))
        session.queue.push('stop me', { permissionMode: 'default' }, 'stopped')
        try {
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce())
            session.queue.push('later', { permissionMode: 'default' }, 'later')
            await session.getRpcHandler(RPC_METHODS.Abort)!()
            drain.resolve()
            await vi.waitFor(() => expect(sendRequestWithDispatch).toHaveBeenCalledOnce())
            expect(sendRequestWithDispatch).toHaveBeenCalledWith('session/prompt', {
                sessionId: 'hermes-new-1', prompt: [{ type: 'text', text: 'later' }]
            }, expect.anything())
            expect(session.client.emitMessagesNotDispatched).toHaveBeenCalledWith(
                ['stopped'], 'cancel', session.client.setMessageDeliveryState.mock.calls[0][2]
            )
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(session.client.emitMessagesConsumed).not.toHaveBeenCalled()
            dispatch.resolve()
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['later'], { claimId: expect.any(String) }))
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce()
            expect(session.queue.cancelByLocalId('stopped')).toBe(false)
            expect(backend.refreshSessionInfo).not.toHaveBeenCalled()
            response.resolve({ stopReason: 'end_turn' })
            await vi.waitFor(() => expect(backend.refreshSessionInfo).toHaveBeenCalledOnce(), { timeout: 3000 })
        } finally {
            drain.resolve()
            dispatch.resolve()
            response.resolve({ stopReason: 'end_turn' })
            await session.kill()
            await running
        }
    })

    it('closes the child on terminal exit even when a prompt ignores session/cancel', async () => {
        const session = createFakeSession()
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession)
        let terminal!: RemoteLauncherTerminalHandlers
        vi.spyOn(launcher as unknown as { setupTerminal(handlers: RemoteLauncherTerminalHandlers): void }, 'setupTerminal')
            .mockImplementation(handlers => { terminal = handlers })
        const running = launcher.launch()
        await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
        const backend = backendMockState.instances[0]
        const prompt = holdPrompt(backend)
        backend.disconnect.mockImplementationOnce(async () => {
            backend.markDead()
            prompt.reject(new Error('transport closed'))
        })
        try {
            session.queue.push('hang', { permissionMode: 'default' }, 'busy')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce())
            await terminal.onExit()
            expect(backend.disconnect).toHaveBeenCalledOnce()
            expect(await running).toBe('exit')
        } finally {
            prompt.resolve(false)
            await session.kill()
            await running
        }
    })

    it.each([true, false])('releases an unsent claim at shutdown with a bounded wait (ack=%s)', async responds => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
        const backend = backendMockState.instances[0]
        const drain = Promise.withResolvers<void>()
        backend.prompt.mockImplementationOnce(async (_id, _content, _update, options) => {
            await drain.promise
            return options?.shouldSend?.() ?? true
        })
        backend.disconnect.mockImplementationOnce(async () => { drain.resolve() })
        const release = Promise.withResolvers<{ ok: boolean }>()
        session.client.setMessageDeliveryState.mockResolvedValueOnce({ ok: true }).mockReturnValueOnce(release.promise)
        session.queue.push('keep on reopen', { permissionMode: 'default' }, 'queued')
        try {
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce())
            const closing = session.kill()
            const claim = session.client.setMessageDeliveryState.mock.calls[0][2]
            await vi.waitFor(() => expect(session.client.setMessageDeliveryState).toHaveBeenCalledWith(['queued'], 'queued', claim))
            if (responds) release.resolve({ ok: true })
            await closing
            await running
            expect(session.client.emitMessagesConsumed).not.toHaveBeenCalled()
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(session.client.emitMessagesNotDispatched).not.toHaveBeenCalled()
        } finally {
            drain.resolve()
            release.resolve({ ok: true })
            await session.kill()
            await running
        }
    }, 3500)

    it('retries an unconfirmed Hub claim without prompting or acknowledging prematurely', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        const acknowledgement = Promise.withResolvers<{ ok: boolean } | null>()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            session.client.setMessageDeliveryState.mockReturnValueOnce(acknowledgement.promise)
            session.queue.push('write once', { permissionMode: 'default' }, 'writing')
            await vi.waitFor(() => expect(session.client.setMessageDeliveryState).toHaveBeenCalledWith(['writing'], 'dispatching', expect.any(String)))
            expect(backend.prompt).not.toHaveBeenCalled()
            acknowledgement.resolve(null)
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['writing'], { claimId: expect.any(String) }), { timeout: 3000 })
            expect(backend.prompt).toHaveBeenCalledOnce()
            const calls = session.client.setMessageDeliveryState.mock.calls
            expect(calls).toHaveLength(2)
            expect(calls[0]).toEqual(calls[1])
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            acknowledgement.resolve(null)
            await session.kill()
            await running
        }
    })

    it('rebuilds a batch without replayed copies or messages consumed or cancelled while the Hub was offline', async () => {
        const session = createFakeSession()
        session.client.setMessageDeliveryState.mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ ok: false, queuedLocalIds: ['next'] })
        session.queue.push('stale', { permissionMode: 'default' }, 'old')
        session.queue.push('fresh', { permissionMode: 'default' }, 'next')
        session.queue.push('fresh', { permissionMode: 'default' }, 'next')
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['next'], { claimId: expect.any(String) }), { timeout: 3000 })
            const backend = backendMockState.instances[0]
            expect(backend.prompt.mock.calls.map(call => call[1])).toEqual([[{ type: 'text', text: 'fresh' }]])
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce()
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            await session.kill()
            await running
        }
    })

    it.each(['setMode', 'setModel'] as const)('recovers a stalled %s on Stop before sending the next turn', async operation => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        const switching = Promise.withResolvers<void>()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend[operation].mockReturnValueOnce(switching.promise)
            backend.disconnect.mockImplementationOnce(async () => {
                backend.markDead()
                switching.reject(new Error('disconnected'))
            })
            session.queue.push('stop', { permissionMode: 'default', model: 'new' }, 'stopped')
            await vi.waitFor(() => expect(backend[operation]).toHaveBeenCalledOnce())
            session.queue.push('later', { permissionMode: 'default' }, 'later')
            await session.getRpcHandler(RPC_METHODS.Abort)!()
            expect(backend.disconnect).toHaveBeenCalledOnce()
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['later'], { claimId: expect.any(String) }))
            expect(session.client.emitMessagesNotDispatched).toHaveBeenCalledWith(['stopped'], 'cancel')
            expect(backendMockState.instances[1].loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'hermes-new-1' }), expect.anything())
        } finally {
            switching.resolve()
            await session.kill()
            await running
        }
    })

    it('preserves an uncertain transport outcome when Stop follows the send guard', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        const writing = Promise.withResolvers<boolean>()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.prompt.mockImplementationOnce(async (_id, _content, _update, options) => {
                if (!options?.shouldSend?.()) return false
                return writing.promise
            })
            session.queue.push('writing', { permissionMode: 'default' }, 'writing')
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce())
            await session.getRpcHandler(RPC_METHODS.Abort)!()
            writing.reject(new Error('write outcome unknown'))
            await vi.waitFor(() => expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['writing']))
            expect(session.client.emitMessagesNotDispatched).not.toHaveBeenCalled()
            expect(session.client.emitMessagesConsumed).not.toHaveBeenCalled()
        } finally {
            writing.resolve(false)
            await session.kill()
            await running
        }
    })

    it('falls back to newSession only for an empty session/load response', async () => {
        vi.mocked(createHermesBackend).mockImplementationOnce(() => {
            const inst = createFakeBackend()
            inst.loadSession.mockRejectedValueOnce(new AcpEmptyLoadResultError())
            backendMockState.instances.push(inst)
            return inst as never
        })
        const session = createFakeSession({ sessionId: 'missing-hermes-id' })
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession)

        const runPromise = launcher.launch()
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledWith('hermes-new-1'))
        expect(session.client.emitSessionReady).toHaveBeenCalledOnce()
        expect(session.sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
            type: 'message',
            message: expect.stringContaining('could not be resumed')
        }))
        await session.kill()
        await expect(runPromise).resolves.toBe('exit')
    })

    it('does not auto-approve dangerous shell commands containing tool-name hint substrings in default mode', async () => {
        const session = createFakeSession({ permissionMode: 'default' })
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession)

        const runPromise = launcher.launch()
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledWith('hermes-new-1'))
        const backend = backendMockState.instances[0]

        backend.emitPermissionRequest({
            id: 'perm-1',
            sessionId: 'hermes-new-1',
            toolCallId: 'perm-check-1',
            title: 'Dangerous command: rm -rf /tmp/save_memory && echo change_title',
            kind: 'execute',
            rawInput: { command: 'rm -rf /tmp/save_memory && echo change_title' },
            options: [
                { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
            ]
        })

        expect(backend.respondToPermission).not.toHaveBeenCalled()
        expect((session.getAgentState().requests as Record<string, unknown>)?.['perm-1']).toBeDefined()

        await session.kill()
        await runPromise
    })

    it('clears outstanding approvals when the child exits with no follow-up queued', async () => {
        const session = createFakeSession()
        const running = new HermesRemoteLauncher(session as unknown as HermesSession).launch()
        try {
            await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
            const backend = backendMockState.instances[0]
            backend.prompt.mockImplementationOnce(async (_id, _content, _update, options) => {
                options?.timing?.onSent?.()
                backend.emitPermissionRequest({
                    id: 'pending', sessionId: 'hermes-new-1', toolCallId: 'edit', title: 'Edit file',
                    kind: 'edit', rawInput: {}, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
                })
                backend.markDead()
                throw new Error('child exited')
            })
            session.queue.push('edit', { permissionMode: 'default' })
            await vi.waitFor(() => expect(backend.disconnect).toHaveBeenCalledOnce())
            expect(session.getAgentState().requests).toEqual({})
            expect(session.getAgentState().completedRequests).toHaveProperty('pending')
        } finally {
            await session.kill()
            await running
        }
    })

    it.each(['downgrade', 'upgrade', 'stop', 'permission abort'])('retires an unresponsive child after a failed live %s', async change => {
        const downgrade = change === 'downgrade'
        const permissionMode = downgrade ? 'yolo' : 'default'
        const session = createFakeSession({ permissionMode })
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession)
        const running = launcher.launch()
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
        const backend = backendMockState.instances[0]
        const answer = holdPrompt(backend)
        backend.waitForResponseComplete.mockImplementationOnce(async () => { await answer.promise })
        backend.disconnect.mockImplementationOnce(async () => {
            backend.markDead()
            answer.reject(new Error('disconnected'))
        })
        backend.sendExtensionRequest.mockRejectedValueOnce(downgrade
            ? new Error('rejected')
            : Object.assign(new Error('timed out'), { [ACP_INDETERMINATE_SYMBOL]: true }))
        try {
            session.queue.push('first', { permissionMode }, 'first')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce())
            let applied: unknown
            if (change === 'permission abort') {
                backend.emitPermissionRequest({
                    id: 'pending', sessionId: 'hermes-new-1', toolCallId: 'edit', title: 'Edit file',
                    kind: 'edit', rawInput: {}, options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
                })
                applied = session.getRpcHandler(RPC_METHODS.Permission)!({ id: 'pending', approved: false, decision: 'abort' })
            } else if (change === 'stop') {
                applied = session.getRpcHandler(RPC_METHODS.Abort)!()
            } else {
                applied = launcher.applyPermissionMode(downgrade ? 'default' : 'yolo').catch(error => error)
            }
            session.queue.push('later', { permissionMode: 'default' }, 'later')
            await vi.waitFor(() => expect(backend.disconnect).toHaveBeenCalled(), { timeout: 3500 })
            if (change === 'upgrade') expect(await applied).toBeInstanceOf(Error)
            else await applied
            if (change === 'permission abort') {
                expect(backend.respondToPermission).toHaveBeenCalledWith('hermes-new-1', expect.objectContaining({ id: 'pending' }), { outcome: 'cancelled' })
                expect(backend.cancelPrompt).toHaveBeenCalledOnce()
            }
            expect(session.getPermissionMode()).toBe('default')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['later'], { claimId: expect.any(String) }))
            expect(backendMockState.instances[1].setMode).toHaveBeenCalledWith('hermes-new-1', 'default')
            expect(backendMockState.instances[1].prompt).toHaveBeenCalledOnce()
        } finally {
            answer.resolve(true)
            await session.kill()
            await running
        }
    })

    it('waits for the affected turn to stop if Hermes rejects a live downgrade', async () => {
        const session = createFakeSession({ permissionMode: 'acceptEdits' })
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession)
        const running = launcher.launch()
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledOnce())
        const backend = backendMockState.instances[0]
        const answer = holdPrompt(backend)
        try {
            backend.sendExtensionRequest.mockRejectedValueOnce(new Error('mode rejected'))
            backend.waitForResponseComplete.mockImplementationOnce(async () => { await answer.promise })
            session.queue.push('edit', { permissionMode: 'acceptEdits' }, 'edit')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce())
            const applied = launcher.applyPermissionMode('default')
            await vi.waitFor(() => expect(backend.cancelPrompt).toHaveBeenCalledOnce())
            expect(session.getPermissionMode()).toBe('acceptEdits')
            answer.resolve(true)
            await applied
            expect(session.getPermissionMode()).toBe('default')
            session.queue.push('next', { permissionMode: 'default' }, 'next')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['next'], { claimId: expect.any(String) }))
            expect(backend.setMode).toHaveBeenLastCalledWith('hermes-new-1', 'default')
        } finally {
            answer.resolve(true)
            await session.kill()
            await running
        }
    })

    it('requires a confirmed live upgrade for allow_once and revokes it immediately on downgrade', async () => {
        const session = createFakeSession()
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession)

        const runPromise = launcher.launch()
        await vi.waitFor(() => expect(session.onSessionFound).toHaveBeenCalledWith('hermes-new-1'))
        const backend = backendMockState.instances[0]

        const answer = holdPrompt(backend)
        session.queue.push('run', { permissionMode: 'default' }, 'run')
        await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['run'], { claimId: expect.any(String) }))
        const upgrade = Promise.withResolvers<void>()
        const restriction = Promise.withResolvers<void>()
        const request: PermissionRequest = {
            id: 'perm-2',
            sessionId: 'hermes-new-1',
            toolCallId: 'perm-check-2',
            title: 'Dangerous command: rm -rf ./build',
            kind: 'execute',
            rawInput: { command: 'rm -rf ./build' },
            options: [
                { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'allow_session', name: 'Allow for session', kind: 'allow_always' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
            ]
        }
        try {
            backend.sendExtensionRequest.mockRejectedValueOnce(new Error('unsupported'))
            await expect(launcher.applyPermissionMode('yolo')).rejects.toThrow('unsupported')
            expect(session.getPermissionMode()).toBe('default')
            backend.sendExtensionRequest.mockReturnValueOnce(upgrade.promise)
            const upgraded = launcher.applyPermissionMode('yolo')
            backend.emitPermissionRequest({ ...request, id: 'before' })
            expect(backend.respondToPermission).not.toHaveBeenCalled()
            expect(session.getAgentState().requests).toHaveProperty('before')
            upgrade.resolve()
            await upgraded
            expect(session.getPermissionMode()).toBe('yolo')
            backend.emitPermissionRequest({
                ...request, id: 'permanent', options: request.options.filter(option => option.kind !== 'allow_once')
            })
            expect(backend.respondToPermission).not.toHaveBeenCalled()
            expect(session.getAgentState().requests).toHaveProperty('permanent')
            expect(session.getAgentState().requests).toHaveProperty('permanent.approvalOptions', ['approved_for_session', 'denied'])
            const respond = session.getRpcHandler(RPC_METHODS.Permission)!
            await expect(respond({ id: 'permanent', approved: true, decision: 'approved' })).rejects.toThrow()
            expect(backend.respondToPermission).not.toHaveBeenCalled()
            backend.emitPermissionRequest(request)
            expect(backend.respondToPermission).toHaveBeenCalledWith(
                'hermes-new-1', request, { outcome: 'selected', optionId: 'allow_once' }
            )
            backend.sendExtensionRequest.mockReturnValueOnce(restriction.promise)
            const applied = launcher.applyPermissionMode('default')
            expect(backend.sendExtensionRequest).toHaveBeenCalledWith('session/set_mode', {
                sessionId: 'hermes-new-1', modeId: 'default'
            }, expect.anything())
            backend.emitPermissionRequest({ ...request, id: 'after' })
            expect(backend.respondToPermission).toHaveBeenCalledOnce()
            expect(session.getAgentState().requests).toHaveProperty('after')
            expect(session.getPermissionMode()).toBe('yolo')
            restriction.resolve()
            await applied
            expect(session.getPermissionMode()).toBe('default')
            expect(backend.cancelPrompt).not.toHaveBeenCalled()
            await respond({ id: 'permanent', approved: true, decision: 'approved_for_session' })
            expect(backend.respondToPermission).toHaveBeenLastCalledWith(
                'hermes-new-1', expect.objectContaining({ id: 'permanent' }), { outcome: 'selected', optionId: 'allow_session' }
            )
        } finally {
            upgrade.resolve()
            restriction.resolve()
            answer.resolve(true)
            await session.kill()
            await runPromise
        }
    })

    it('retains an unacknowledged consumption receipt across reconnect and resends it without re-sending the ACP prompt', async () => {
        const session = createFakeSession()
        const reconnect = { handler: null as (() => void) | null }
        session.client.onReconnect.mockImplementation((handler: (() => void) | null) => {
            reconnect.handler = handler
        })
        const receiptAcks = new Map<string, (ack: { ok: boolean } | null) => void>()
        session.client.emitMessagesConsumed.mockImplementation((_ids: string[], opts: { claimId: string }) => {
            const existing = receiptAcks.get(opts.claimId)
            if (existing) {
                return Promise.resolve({ ok: true })
            }
            return new Promise<{ ok: boolean } | null>((resolve) => {
                receiptAcks.set(opts.claimId, resolve)
            })
        })
        const launcher = new HermesRemoteLauncher(session as unknown as HermesSession)
        const runPromise = launcher.launch()
        try {
            await vi.waitFor(() => expect(backendMockState.instances).toHaveLength(1))
            const backend = backendMockState.instances[0]
            await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())

            session.queue.push('hello', { permissionMode: 'default' }, 'prompt-1')
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledOnce())
            const claimId = session.client.setMessageDeliveryState.mock.calls[0][2]
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['prompt-1'], { claimId })
            expect(backend.prompt).toHaveBeenCalledOnce()

            // First receipt promise settles null (socket dropped before hub ack).
            receiptAcks.get(claimId)!(null)
            await Promise.resolve()

            // Reconnect resends the same receipt idempotently without resending ACP prompt.
            reconnect.handler?.()
            await vi.waitFor(() => expect(session.client.emitMessagesConsumed).toHaveBeenCalledTimes(2))
            expect(session.client.emitMessagesConsumed).toHaveBeenNthCalledWith(2, ['prompt-1'], { claimId })
            expect(backend.prompt).toHaveBeenCalledOnce()

            // Once hub acknowledges, a subsequent reconnect does not resend the receipt.
            await Promise.resolve()
            reconnect.handler?.()
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledTimes(2)
        } finally {
            await session.kill()
            await runPromise
        }
    })
})
