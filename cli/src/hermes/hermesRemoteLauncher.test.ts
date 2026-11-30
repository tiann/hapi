import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { AcpSdkBackend } from '@/agent/backends/acp/AcpSdkBackend'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import { createHermesModelPreferenceController } from './runHermes'
import type { HermesMode } from './types'

const harness = vi.hoisted(() => ({
    backend: null as Record<string, ReturnType<typeof vi.fn>> | null,
    newSessionConfig: null as unknown,
    loadSessionError: null as Error | null,
    loadSessionResponse: { modes: { currentModeId: 'default', availableModes: [] } } as unknown,
    configuredModelsResolver: null as ((currentModelId?: string | null, acpModels?: unknown) => unknown) | null,
    rejectModels: null as ((model: string) => boolean) | null,
    prompts: [] as unknown[][],
    modelsMetadata: null as {
        availableModels: Array<{ modelId: string; name?: string; description?: string }>
        currentModelId: string | null
    } | null,
    setModelCalls: [] as Array<{ sessionId: string; model: string }>,
    setModeCalls: [] as Array<{ sessionId: string; modeId: string }>,
    newSessionBlocker: null as null | Promise<void>,
    promptBlocker: null as null | Promise<void>,
    permissionModeGetter: null as (() => unknown) | null,
    happyServerStopped: false
}))

vi.mock('./utils/hermesConfiguredModels', async () => {
    const actual = await vi.importActual<typeof import('./utils/hermesConfiguredModels')>('./utils/hermesConfiguredModels')
    return {
        ...actual,
        resolveHermesConfigModels: vi.fn((
            configPath?: string,
            currentModelId?: string | null,
            acpModels?: unknown
        ) => {
            if (harness.configuredModelsResolver) {
                return harness.configuredModelsResolver(currentModelId, acpModels)
            }
            if (configPath) {
                return actual.resolveHermesConfigModels(
                    configPath,
                    currentModelId,
                    acpModels as Parameters<typeof actual.resolveHermesConfigModels>[2]
                )
            }
            return null
        }),
        normalizeHermesCurrentModelId: vi.fn((
            currentModelId: string | null | undefined,
            availableModels: Parameters<typeof actual.normalizeHermesCurrentModelId>[1],
            configPath?: string
        ) => {
            if (harness.configuredModelsResolver || configPath) {
                return actual.normalizeHermesCurrentModelId(currentModelId, availableModels, configPath)
            }
            return currentModelId ?? null
        })
    }
})

vi.mock('./utils/hermesBackend', () => ({
    createHermesBackend: vi.fn(() => {
        const backend = {
            initialize: vi.fn(async () => {}),
            newSession: vi.fn(async (config: unknown) => {
                harness.newSessionConfig = config
                if (harness.newSessionBlocker) {
                    await harness.newSessionBlocker
                }
                return 'hermes-session-1'
            }),
            loadSession: vi.fn(async (config: { sessionId: string; validateResponse?: (res: unknown) => void }) => {
                if (harness.loadSessionError) throw harness.loadSessionError
                config.validateResponse?.(harness.loadSessionResponse)
                return config.sessionId
            }),
            prompt: vi.fn(async (
                _sessionId: string,
                content: unknown[],
                onUpdate: (message: unknown) => void,
                options?: { shouldSend?: () => boolean; timing?: { onSent?: () => void } }
            ) => {
                if (options?.shouldSend && !options.shouldSend()) {
                    return false
                }
                options?.timing?.onSent?.()
                harness.prompts.push(content)
                if (harness.promptBlocker) {
                    await harness.promptBlocker
                }
                onUpdate({ type: 'text', text: 'answer' })
                return true
            }),
            cancelPrompt: vi.fn(async () => {}),
            getSessionModelsMetadata: vi.fn(() => harness.modelsMetadata),
            setModel: vi.fn(async (sessionId: string, model: string) => {
                if (harness.rejectModels?.(model)) {
                    throw new Error(`Model ${model} rejected`)
                }
                harness.setModelCalls.push({ sessionId, model })
            }),
            setMode: vi.fn(async (sessionId: string, modeId: string) => {
                harness.setModeCalls.push({ sessionId, modeId })
            }),
            onSessionInfoUpdate: vi.fn(),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn(),
            disconnect: vi.fn(async () => {})
        }
        harness.backend = backend
        return backend
    })
}))

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: vi.fn(async () => ({
        server: {
            stop: () => {
                harness.happyServerStopped = true
            }
        },
        mcpServers: {
            happy: { command: 'node', args: ['bridge.js'] }
        }
    }))
}))

vi.mock('@/agent/acpSessionTitle', () => ({
    createAcpSessionTitleSync: vi.fn(() => ({ markManualTitle: vi.fn() })),
    registerAcpSessionTitleSync: vi.fn()
}))

vi.mock('@/modules/common/permission/AcpPermissionHandler', () => ({
    AcpPermissionHandler: class {
        constructor(_client: unknown, _backend: unknown, getPermissionMode: () => unknown) {
            harness.permissionModeGetter = getPermissionMode
        }
        async cancelAll(): Promise<void> {}
    }
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import {
    HermesRemoteLauncher,
    validateHermesLoadSessionResponse
} from './hermesRemoteLauncher'

function createSessionWithBatches(
    batches: Array<[string, HermesMode]>,
    opts: { sessionId?: string | null; permissionMode?: 'default' | 'read-only' | 'safe-yolo' | 'yolo'; keepQueueOpen?: boolean } = {}
) {
    const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
    for (const [message, mode] of batches) {
        queue.push(message, mode)
    }
    if (!opts.keepQueueOpen) queue.close()

    const handlers = new Map<string, (params?: unknown) => Promise<unknown>>()
    let currentSessionId = opts.sessionId ?? null
    let currentPermissionMode = opts.permissionMode ?? 'default'

    const session = {
        path: '/tmp/project',
        logPath: '/tmp/hermes.log',
        get sessionId() {
            return currentSessionId
        },
        getPermissionMode: () => currentPermissionMode,
        queue,
        onSessionFound: vi.fn((id: string) => {
            currentSessionId = id
        }),
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        client: {
            emitSessionReady: vi.fn(),
            rpcHandlerManager: {
                registerHandler: vi.fn((name: string, fn: (params?: unknown) => Promise<unknown>) => {
                    handlers.set(name, fn)
                })
            }
        }
    }

    return {
        session,
        handlers,
        setPermissionMode: (mode: 'default' | 'read-only' | 'safe-yolo' | 'yolo') => {
            currentPermissionMode = mode
        }
    }
}

describe('HermesRemoteLauncher', () => {
    afterEach(() => {
        harness.backend = null
        harness.newSessionConfig = null
        harness.loadSessionError = null
        harness.loadSessionResponse = { modes: { currentModeId: 'default', availableModes: [] } }
        harness.configuredModelsResolver = null
        harness.rejectModels = null
        harness.prompts = []
        harness.modelsMetadata = null
        harness.setModelCalls = []
        harness.setModeCalls = []
        harness.newSessionBlocker = null
        harness.promptBlocker = null
        harness.permissionModeGetter = null
        harness.happyServerStopped = false
    })

    it('registers ListHermesModels before startup completes and returns available models', async () => {
        let unblock!: () => void
        harness.newSessionBlocker = new Promise<void>((resolve) => {
            unblock = resolve
        })
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'anthropic/claude-sonnet-4' },
                { modelId: 'openrouter:openai/gpt-5', name: 'openai/gpt-5' }
            ],
            currentModelId: 'openrouter:anthropic/claude-sonnet-4'
        }

        const { session, handlers } = createSessionWithBatches([])
        const launcher = new HermesRemoteLauncher(session as never)
        const launchPromise = launcher.launch()

        // Wait a microtask for registerHandler to run while newSession is parked
        await new Promise((r) => setTimeout(r, 10))
        const listModels = handlers.get(RPC_METHODS.ListHermesModels)
        expect(listModels).toBeDefined()

        const catalogPromise = listModels!()
        unblock()
        const catalog = await catalogPromise
        await launchPromise

        expect(catalog).toEqual({
            success: true,
            availableModels: harness.modelsMetadata.availableModels,
            currentModelId: 'openrouter:anthropic/claude-sonnet-4'
        })
        expect(harness.happyServerStopped).toBe(true)
    })

    it('wires HAPI MCP bridge, permissionMode -> ACP setMode, and model reset to initialBackendModel', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'anthropic/claude-sonnet-4' },
                { modelId: 'openrouter:openai/gpt-5', name: 'openai/gpt-5' }
            ],
            currentModelId: 'openrouter:anthropic/claude-sonnet-4'
        }

        const { session } = createSessionWithBatches(
            [
                ['first', { permissionMode: 'yolo', model: 'openrouter:openai/gpt-5' }],
                ['second', { permissionMode: 'safe-yolo', model: null }]
            ],
            { permissionMode: 'yolo' }
        )

        const launcher = new HermesRemoteLauncher(session as never)
        await launcher.launch()

        expect(harness.newSessionConfig).toEqual({
            cwd: '/tmp/project',
            mcpServers: [{ name: 'happy', command: 'node', args: ['bridge.js'], env: [] }]
        })
        expect(harness.permissionModeGetter?.()).toBe('yolo')
        expect(harness.setModeCalls).toEqual([
            { sessionId: 'hermes-session-1', modeId: 'dont_ask' },
            { sessionId: 'hermes-session-1', modeId: 'accept_edits' }
        ])
        expect(harness.setModelCalls).toEqual([
            { sessionId: 'hermes-session-1', model: 'openrouter:openai/gpt-5' },
            { sessionId: 'hermes-session-1', model: 'openrouter:anthropic/claude-sonnet-4' }
        ])
        expect(harness.prompts).toHaveLength(2)
    })

    it('cancels prompt on abort without disconnecting the backend', async () => {
        harness.modelsMetadata = {
            availableModels: [{ modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'claude-sonnet-4' }],
            currentModelId: 'openrouter:anthropic/claude-sonnet-4'
        }

        let releasePrompt!: () => void
        harness.promptBlocker = new Promise<void>((resolve) => {
            releasePrompt = resolve
        })

        const { session, handlers } = createSessionWithBatches([['hello', { permissionMode: 'default' }]], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never)
        const launchPromise = launcher.launch()

        await new Promise((r) => setTimeout(r, 10))
        const backend = harness.backend!
        const abortHandler = handlers.get('abort')
        expect(abortHandler).toBeDefined()
        session.queue.push('follow-up', { permissionMode: 'default' })
        await abortHandler!()
        releasePrompt()
        session.queue.close()
        await launchPromise

        expect(harness.prompts.at(-1)).toEqual([{ type: 'text', text: 'follow-up' }])
        expect(backend.cancelPrompt).toHaveBeenCalledWith('hermes-session-1')
    })

    it('keeps a failed permission downgrade queued and cancellable without dispatch', async () => {
        const { session, handlers } = createSessionWithBatches([['first', { permissionMode: 'yolo' }]], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never)
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            harness.backend!.setMode.mockRejectedValueOnce(new Error('mode rejected'))
            session.queue.push('restricted', { permissionMode: 'read-only' }, 'pending')
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message', message: expect.stringContaining('permission change failed')
            }))
            expect(session.queue.cancelByLocalId('pending')).toBe(true)
            expect(harness.prompts).toHaveLength(1)
        } finally {
            session.queue.close()
            await handlers.get('abort')!()
            await running
        }
    })

    it('defers acknowledgement and retries a batch stopped during model selection', async () => {
        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const commit = vi.spyOn(session.queue, 'commitBatch')
        const running = new HermesRemoteLauncher(session as never).launch()
        let release!: () => void
        try {
            await vi.waitFor(() => expect(handlers.has('abort')).toBe(true))
            harness.backend!.setModel.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve }))
            session.queue.push('queued', { model: 'new-model', permissionMode: 'default' })
            await vi.waitFor(() => expect(release).toBeDefined())
            await handlers.get('abort')!()
            expect(commit).not.toHaveBeenCalled()
            expect(harness.prompts).toHaveLength(0)
            release()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(commit).toHaveBeenCalledTimes(1)
        } finally {
            release?.()
            session.queue.close()
            await running
        }
    })

    it('keeps an idle session connected after abort and accepts the next prompt', async () => {
        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const wait = vi.spyOn(session.queue, 'waitForDeferredBatch')
        const launcher = new HermesRemoteLauncher(session as never)
        const launchPromise = launcher.launch()

        try {
            await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1))
            const backend = harness.backend!
            await handlers.get('abort')!()
            await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(2))
            expect(backend.disconnect).not.toHaveBeenCalled()
            expect(harness.happyServerStopped).toBe(false)

            session.queue.push('after abort', { permissionMode: 'default' })
            await vi.waitFor(() => expect(harness.prompts).toEqual([
                [{ type: 'text', text: 'after abort' }]
            ]))
        } finally {
            session.queue.close()
            await launchPromise
        }
    })

    it('preserves the existing native session ID and surfaces the error when loadSession fails on resume', async () => {
        harness.loadSessionError = new Error('session not found')
        harness.modelsMetadata = {
            availableModels: [{ modelId: 'openrouter:anthropic/claude-sonnet-4', name: 'claude-sonnet-4' }],
            currentModelId: 'openrouter:anthropic/claude-sonnet-4'
        }

        const { session } = createSessionWithBatches([], { sessionId: 'stale-hermes-id' })
        const launcher = new HermesRemoteLauncher(session as never)
        await expect(launcher.launch()).rejects.toThrow('session not found')

        expect(harness.backend?.loadSession).toHaveBeenCalled()
        expect(harness.backend?.newSession).not.toHaveBeenCalled()
        expect(session.onSessionFound).not.toHaveBeenCalled()
        expect(session.sessionId).toBe('stale-hermes-id')
        expect(session.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: 'Hermes resume failed: session not found'
        })
    })

    it('defers acknowledgement and requeues a batch when Stop arrives during the ACP pre-send wait', async () => {
        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const commit = vi.spyOn(session.queue, 'commitBatch')
        const running = new HermesRemoteLauncher(session as never).launch()
        let releasePreSend!: () => void
        try {
            await vi.waitFor(() => expect(handlers.has('abort')).toBe(true))
            harness.backend!.prompt.mockImplementationOnce(async (
                _sessionId: string,
                content: unknown[],
                onUpdate: (message: unknown) => void,
                options?: { shouldSend?: () => boolean; timing?: { onSent?: () => void } }
            ) => {
                await new Promise<void>((resolve) => {
                    releasePreSend = resolve
                })
                if (options?.shouldSend && !options.shouldSend()) {
                    return false
                }
                options?.timing?.onSent?.()
                harness.prompts.push(content)
                onUpdate({ type: 'text', text: 'answer' })
                return true
            })

            session.queue.push('stopped during pre-send drain', { permissionMode: 'default' })
            await vi.waitFor(() => expect(releasePreSend).toBeDefined())
            expect(commit).not.toHaveBeenCalled()

            await handlers.get('abort')!()
            expect(commit).not.toHaveBeenCalled()
            expect(harness.prompts).toHaveLength(0)

            releasePreSend()
            await vi.waitFor(() => expect(harness.prompts).toEqual([
                [{ type: 'text', text: 'stopped during pre-send drain' }]
            ]))
            expect(commit).toHaveBeenCalledTimes(1)
        } finally {
            releasePreSend?.()
            session.queue.close()
            await running
        }
    })

    it('reconnects and reloads the native session when the transport closes before mode setup', async () => {
        const { session } = createSessionWithBatches([['first', { permissionMode: 'default' }]], { keepQueueOpen: true })
        const commit = vi.spyOn(session.queue, 'commitBatch')
        const running = new HermesRemoteLauncher(session as never).launch()
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            const firstBackend = harness.backend!
            firstBackend.setMode.mockRejectedValueOnce(new Error('ACP transport is closed'))

            session.queue.push('after transport closed', { permissionMode: 'yolo' })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

            expect(firstBackend.disconnect).toHaveBeenCalledTimes(1)
            expect(harness.backend).not.toBe(firstBackend)
            expect(harness.backend!.loadSession).toHaveBeenCalledWith(
                expect.objectContaining({ sessionId: 'hermes-session-1' })
            )
            expect(harness.prompts[1]).toEqual([{ type: 'text', text: 'after transport closed' }])
            expect(commit).toHaveBeenCalledTimes(2)
        } finally {
            session.queue.close()
            await running
        }
    })

    it('exits with an error and keeps the batch unacknowledged when transport reconnect fails', async () => {
        const { session } = createSessionWithBatches([['first', { permissionMode: 'default' }]], { keepQueueOpen: true })
        const commit = vi.spyOn(session.queue, 'commitBatch')
        const release = vi.spyOn(session.queue, 'releaseBatch')
        const running = new HermesRemoteLauncher(session as never).launch()

        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        expect(commit).toHaveBeenCalledTimes(1)

        harness.backend!.setMode.mockRejectedValueOnce(new Error('ACP transport is closed'))
        harness.loadSessionError = new Error('ACP transport is closed')
        session.queue.push('unsent turn', { permissionMode: 'yolo' }, 'unsent-local-id')

        await expect(running).rejects.toThrow('ACP transport is closed')
        expect(commit).toHaveBeenCalledTimes(1)
        expect(release).toHaveBeenCalledTimes(1)
        expect(harness.prompts).toHaveLength(1)
    })

    it('emits session-ready only after loadSession succeeds on resume', async () => {
        const { session: okSession } = createSessionWithBatches([], { sessionId: 'resume-ok-id' })
        await new HermesRemoteLauncher(okSession as never).launch()
        expect(okSession.client.emitSessionReady).toHaveBeenCalledTimes(1)

        harness.loadSessionError = new Error('load failed')
        const { session: failSession } = createSessionWithBatches([], { sessionId: 'resume-fail-id' })
        await expect(new HermesRemoteLauncher(failSession as never).launch()).rejects.toThrow('load failed')
        expect(failSession.client.emitSessionReady).not.toHaveBeenCalled()
    })

    it('pins AcpPermissionHandler mode to the active turn even if session preference flips mid-turn or after reconnect', async () => {
        let releasePrompt!: () => void
        harness.promptBlocker = new Promise<void>((resolve) => {
            releasePrompt = resolve
        })
        const { session, setPermissionMode } = createSessionWithBatches(
            [['first turn', { permissionMode: 'default' }]],
            { permissionMode: 'default', keepQueueOpen: true }
        )
        const running = new HermesRemoteLauncher(session as never).launch()
        try {
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(harness.permissionModeGetter?.()).toBe('default')

            // User upgrades session preference to yolo while turn 1 is in flight.
            setPermissionMode('yolo')
            expect(harness.permissionModeGetter?.()).toBe('default')

            releasePrompt()
            harness.promptBlocker = null
            await vi.waitFor(() => expect(harness.permissionModeGetter?.()).toBe('yolo'))

            // Also verify reconnect preserves turn-scoped isolation.
            harness.promptBlocker = new Promise<void>((resolve) => {
                releasePrompt = resolve
            })
            harness.backend!.setMode.mockRejectedValueOnce(new Error('ACP transport is closed'))
            setPermissionMode('read-only')
            session.queue.push('second turn', { permissionMode: 'read-only' })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            expect(harness.permissionModeGetter?.()).toBe('read-only')
            setPermissionMode('yolo')
            expect(harness.permissionModeGetter?.()).toBe('read-only')

            releasePrompt()
            await vi.waitFor(() => expect(harness.permissionModeGetter?.()).toBe('yolo'))
        } finally {
            releasePrompt?.()
            session.queue.close()
            await running
        }
    })

    it('handles /model <arg> via backend.setModel, notifies state, avoids stale revert, and passes bare /model through', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-a', name: 'Model A' },
                { modelId: 'model-b', name: 'Model B' }
            ],
            currentModelId: 'model-a'
        }
        const onModelChanged = vi.fn(() => true)
        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never, {
            initialModelRevision: 0,
            onModelChanged
        })
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))

            // 1. /model model-b calls backend.setModel without backend.prompt and updates catalog.
            session.queue.push('/model model-b', { permissionMode: 'default', model: 'model-a', modelRevision: 0 })
            await vi.waitFor(() => expect(onModelChanged).toHaveBeenCalledWith('model-b', 0))
            expect(harness.setModelCalls).toEqual([{ sessionId: 'hermes-session-1', model: 'model-b' }])
            expect(harness.prompts).toHaveLength(0)
            expect(session.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
                type: 'message',
                message: 'Switched model to model-b'
            }))
            expect(await handlers.get(RPC_METHODS.ListHermesModels)!()).toMatchObject({
                success: true,
                currentModelId: 'model-b'
            })

            // 2. A stale queued prompt carrying rev 0 & model-a does not revert backend back to model-a.
            session.queue.push('stale batch turn', { permissionMode: 'default', model: 'model-a', modelRevision: 0 })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(harness.setModelCalls).toHaveLength(1)

            // 3. Explicit UI switch back to model-a with newer revision (rev 2) DOES switch backend to model-a.
            session.queue.push('explicit switch back', { permissionMode: 'default', model: 'model-a', modelRevision: 2 })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            expect(harness.setModelCalls).toEqual([
                { sessionId: 'hermes-session-1', model: 'model-b' },
                { sessionId: 'hermes-session-1', model: 'model-a' }
            ])

            // 4. Bare /model continues through backend.prompt for Hermes native status/help output.
            session.queue.push('/model', { permissionMode: 'default', model: 'model-a', modelRevision: 2 })
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(3))
            expect(harness.prompts[2]).toEqual([{ type: 'text', text: '/model' }])
        } finally {
            session.queue.close()
            await running
        }
    })

    it('preserves a newer picker model selection if a slash /model switch completes while the picker already moved on', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-a', name: 'Model A' },
                { modelId: 'model-b', name: 'Model B' }
            ],
            currentModelId: 'model-init'
        }
        let releaseSlash!: () => void
        let modelRevision = 0
        let pickerModel = 'model-init'
        const onModelChanged = vi.fn((model: string | null, expectedRev?: number) => {
            if (expectedRev !== undefined && expectedRev !== modelRevision) {
                return false
            }
            pickerModel = model ?? 'model-init'
            return true
        })

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const running = new HermesRemoteLauncher(session as never, {
            initialModelRevision: 0,
            onModelChanged
        }).launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
            harness.backend!.setModel.mockImplementationOnce(async (sessionId: string, model: string) => {
                harness.setModelCalls.push({ sessionId, model })
                await new Promise<void>((resolve) => {
                    releaseSlash = resolve
                })
            })

            session.queue.push('/model model-a', { permissionMode: 'default', model: 'model-init', modelRevision: 0 })
            await vi.waitFor(() => expect(releaseSlash).toBeDefined())

            // User concurrently selects model-b in the web picker (advancing revision to 1)
            // and queues a follow-up prompt before /model model-a finishes.
            modelRevision = 1
            pickerModel = 'model-b'
            session.queue.push('turn after picker change', {
                permissionMode: 'default',
                model: 'model-b',
                modelRevision: 1
            })

            releaseSlash()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

            expect(onModelChanged).toHaveBeenCalledWith('model-a', 0)
            expect(pickerModel).toBe('model-b')
            expect(harness.setModelCalls).toEqual([
                { sessionId: 'hermes-session-1', model: 'model-a' },
                { sessionId: 'hermes-session-1', model: 'model-b' }
            ])
        } finally {
            releaseSlash?.()
            session.queue.close()
            await running
        }
    })

    it('keeps consecutive queued /model commands in order before an already-queued prompt without reverting', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-init', name: 'Init' },
                { modelId: 'model-a', name: 'Model A' },
                { modelId: 'model-b', name: 'Model B' }
            ],
            currentModelId: 'model-init'
        }
        let releaseFirstSlash!: () => void
        const pickerRevision = 0
        let pickerModel = 'model-init'
        const onModelChanged = vi.fn((model: string | null, expectedRev?: number) => {
            if (expectedRev !== undefined && expectedRev !== pickerRevision) {
                return false
            }
            pickerModel = model ?? 'model-init'
            return true
        })

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const running = new HermesRemoteLauncher(session as never, {
            initialModelRevision: 0,
            onModelChanged
        }).launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
            harness.backend!.setModel.mockImplementationOnce(async (sessionId: string, model: string) => {
                harness.setModelCalls.push({ sessionId, model })
                await new Promise<void>((resolve) => {
                    releaseFirstSlash = resolve
                })
            })

            session.queue.pushIsolated('/model model-a', { permissionMode: 'default', model: 'model-init', modelRevision: 0 })
            await vi.waitFor(() => expect(releaseFirstSlash).toBeDefined())
            session.queue.pushIsolated('/model model-b', { permissionMode: 'default', model: 'model-init', modelRevision: 0 })
            session.queue.push('prompt behind both switches', { permissionMode: 'default', model: 'model-init', modelRevision: 0 })

            releaseFirstSlash()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

            expect(onModelChanged.mock.calls).toEqual([
                ['model-a', 0],
                ['model-b', 0]
            ])
            expect(pickerModel).toBe('model-b')
            expect(harness.setModelCalls).toEqual([
                { sessionId: 'hermes-session-1', model: 'model-a' },
                { sessionId: 'hermes-session-1', model: 'model-b' }
            ])
            expect(harness.prompts).toEqual([[{ type: 'text', text: 'prompt behind both switches' }]])
        } finally {
            releaseFirstSlash?.()
            session.queue.close()
            await running
        }
    })

    it('holds the prompt without calling backend.prompt when explicit setModel fails until user selects a usable model (including active initial model)', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-init', name: 'Init' },
                { modelId: 'model-good', name: 'Good' }
            ],
            currentModelId: 'model-init'
        }
        const controller = createHermesModelPreferenceController('model-init', () => {})

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never, {
            initialModelRevision: controller.getRevision(),
            modelRetryDelayMs: 25,
            getModelPreference: () => ({
                model: controller.getModel(),
                revision: controller.getRevision()
            })
        })
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
            harness.backend!.setModel.mockImplementation(async (sessionId: string, model: string) => {
                if (model === 'bad-model') {
                    throw new Error('removed model')
                }
                harness.setModelCalls.push({ sessionId, model })
            })

            const revBad = controller.applyConfigModel('bad-model')
            session.queue.push('hold until usable model', { permissionMode: 'default', model: 'bad-model', modelRevision: revBad }, 'held-explicit')

            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Hermes model switch to bad-model failed')
            }))
            // Desired selection stays bad-model so selecting model-init or model-good in the picker remains actionable.
            expect(controller.getModel()).toBe('bad-model')
            expect(harness.prompts).toHaveLength(0)

            // Picking a valid model updates preference revision and unparks the held prompt immediately.
            controller.applyConfigModel('model-good')
            launcher.notifyModelPreferenceChanged()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(harness.setModelCalls).toEqual([{ sessionId: 'hermes-session-1', model: 'model-good' }])
            expect(harness.prompts[0]).toEqual([{ type: 'text', text: 'hold until usable model' }])
        } finally {
            session.queue.close()
            await running
        }
    })

    it('holds the prompt and keeps it cancellable when resetting to Default fails', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-init', name: 'Init' },
                { modelId: 'model-custom', name: 'Custom' }
            ],
            currentModelId: 'model-init'
        }
        const controller = createHermesModelPreferenceController('model-custom', () => {})
        const revCustom = controller.applyConfigModel('model-custom')

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never, {
            initialModelRevision: 0,
            modelRetryDelayMs: 25,
            getModelPreference: () => ({
                model: controller.getModel(),
                revision: controller.getRevision()
            })
        })
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
            session.queue.push('turn on custom', { permissionMode: 'default', model: 'model-custom', modelRevision: revCustom }, 'ok-turn')
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

            harness.backend!.setModel.mockImplementation(async (sessionId: string, model: string) => {
                if (model === 'model-init') {
                    throw new Error('default provider unavailable')
                }
                harness.setModelCalls.push({ sessionId, model })
            })

            const revDefault = controller.applyConfigModel(null)
            session.queue.push('turn on rejected default', { permissionMode: 'default', model: null, modelRevision: revDefault }, 'held-default')

            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Hermes model reset to Default (model-init) failed')
            }))
            expect(harness.prompts).toHaveLength(1)

            expect(session.queue.cancelByLocalId('held-default')).toBe(true)
            launcher.notifyQueueChanged()
            await handlers.get('abort')!()
        } finally {
            session.queue.close()
            await running
        }
        expect(harness.prompts).toHaveLength(1)
    })

    it('holds prompts after startup setModel rejects opts.model until user selects a usable model', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-init', name: 'Init' },
                { modelId: 'model-usable', name: 'Usable' }
            ],
            currentModelId: 'model-init'
        }
        harness.rejectModels = (model) => model === 'bad-launch-model'
        const controller = createHermesModelPreferenceController('bad-launch-model', () => {})
        const onConfigDiscovered = vi.fn()

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never, {
            model: 'bad-launch-model',
            initialModelRevision: controller.getRevision(),
            modelRetryDelayMs: 25,
            getModelPreference: () => ({
                model: controller.getModel(),
                revision: controller.getRevision()
            }),
            onConfigDiscovered
        })
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Hermes model switch to bad-launch-model failed')
            }))
            expect(onConfigDiscovered).not.toHaveBeenCalled()
            expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true)

            session.queue.push('prompt after failed startup model', {
                permissionMode: 'default',
                model: controller.getModel() ?? undefined,
                modelRevision: controller.getRevision()
            }, 'p-startup-fail')
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Prompt remains queued — choose a usable model or cancel it')
            }))
            expect(harness.prompts).toHaveLength(0)

            controller.applyConfigModel('model-usable')
            launcher.notifyModelPreferenceChanged()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(harness.setModelCalls).toEqual([{ sessionId: 'hermes-session-1', model: 'model-usable' }])
            expect(harness.prompts[0]).toEqual([{ type: 'text', text: 'prompt after failed startup model' }])
        } finally {
            session.queue.close()
            await running
        }
    })

    it('holds queued prompts when reconnect setModel fails to restore a prior /model choice instead of running on discoveredModel', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-init', name: 'Init' },
                { modelId: 'model-custom', name: 'Custom' },
                { modelId: 'model-usable', name: 'Usable' }
            ],
            currentModelId: 'model-init'
        }
        const controller = createHermesModelPreferenceController('model-init', () => {})
        const onModelChanged = vi.fn((model: string | null, expectedRev?: number) => {
            return controller.applyBackendModelChange(model, expectedRev)
        })

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never, {
            initialModelRevision: controller.getRevision(),
            modelRetryDelayMs: 25,
            getModelPreference: () => ({
                model: controller.getModel(),
                revision: controller.getRevision()
            }),
            onModelChanged
        })
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))

            // 1. Switch to model-custom via /model at picker revision 0.
            session.queue.pushIsolated('/model model-custom', { permissionMode: 'default', model: 'model-init', modelRevision: 0 })
            await vi.waitFor(() => expect(onModelChanged).toHaveBeenCalledWith('model-custom', 0))

            // 2. Simulate closed transport + reconnect failing to restore model-custom.
            harness.backend!.setMode.mockRejectedValueOnce(new Error('ACP transport is closed'))
            harness.rejectModels = (model) => model === 'model-custom'
            session.queue.push('prompt queued with stale picker model', {
                permissionMode: 'yolo',
                model: 'model-init',
                modelRevision: 0
            }, 'p-reconnect-fail')

            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Hermes model restore to model-custom failed after reconnect')
            }))
            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Prompt remains queued — choose a usable model or cancel it')
            }))
            expect(harness.prompts).toHaveLength(0)

            // 3. Selecting a usable model in the picker unparks the held prompt onto that model.
            controller.applyConfigModel('model-usable')
            launcher.notifyModelPreferenceChanged()
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(harness.setModelCalls).toEqual([
                { sessionId: 'hermes-session-1', model: 'model-custom' },
                { sessionId: 'hermes-session-1', model: 'model-usable' }
            ])
            expect(harness.prompts[0]).toEqual([{ type: 'text', text: 'prompt queued with stale picker model' }])
        } finally {
            session.queue.close()
            await running
        }
    })

    it('preserves queued model choices across normal, startup, and reconnect multi-retries when prompts arrive during retry delays', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-a', name: 'Model A' },
                { modelId: 'model-b', name: 'Model B' },
                { modelId: 'model-c', name: 'Model C' }
            ],
            currentModelId: 'model-a'
        }
        let syncedModel: string | null = 'model-b'
        const controller = createHermesModelPreferenceController('model-b', (model) => {
            syncedModel = model
        })
        const onModelChanged = vi.fn((model: string | null, expectedRev?: number) => {
            return controller.applyBackendModelChange(model, expectedRev)
        })

        // Startup fails model-b AND the first queued retry also fails before retry #2 recovers.
        let modelBFailuresRemaining = 2
        harness.rejectModels = (model) => {
            if (model === 'model-b' && modelBFailuresRemaining > 0) {
                modelBFailuresRemaining -= 1
                return true
            }
            return false
        }

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never, {
            model: 'model-b',
            initialModelRevision: controller.getRevision(),
            modelRetryDelayMs: 25,
            getModelPreference: () => ({
                model: controller.getModel(),
                revision: controller.getRevision()
            }),
            onModelChanged
        })
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))

            // 1. Startup failed (#1). Queue prompt 1; its first retry also fails (#2), then queue prompt 2 during the retry delay.
            session.queue.push('startup retry prompt 1', {
                permissionMode: 'default',
                model: controller.getModel() ?? undefined,
                modelRevision: controller.getRevision()
            }, 'p-startup-1')
            await vi.waitFor(() => expect(modelBFailuresRemaining).toBe(0))
            session.queue.push('startup retry prompt 2', {
                permissionMode: 'default',
                model: controller.getModel() ?? undefined,
                modelRevision: controller.getRevision()
            }, 'p-startup-2')

            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            expect(controller.getModel()).toBe('model-b')
            expect(syncedModel).toBe('model-b')
            expect(harness.setModelCalls).toEqual([{ sessionId: 'hermes-session-1', model: 'model-b' }])

            // 2. Reconnect after /model model-c fails on reconnect (#1) AND on first queued retry (#2);
            //    a second prompt queued during the delay must ALSO run on model-c without reverting to model-a.
            session.queue.pushIsolated('/model model-c', {
                permissionMode: 'default',
                model: controller.getModel() ?? undefined,
                modelRevision: controller.getRevision()
            })
            await vi.waitFor(() => expect(controller.getModel()).toBe('model-c'))

            let modelCFailuresRemaining = 2
            harness.rejectModels = (model) => {
                if (model === 'model-c' && modelCFailuresRemaining > 0) {
                    modelCFailuresRemaining -= 1
                    return true
                }
                return false
            }
            harness.backend!.setMode.mockRejectedValueOnce(new Error('ACP transport is closed'))
            session.queue.push('reconnect retry prompt 1', {
                permissionMode: 'yolo',
                model: 'model-a',
                modelRevision: 0
            }, 'p-reconnect-1')
            await vi.waitFor(() => expect(modelCFailuresRemaining).toBe(0))
            session.queue.push('reconnect retry prompt 2', {
                permissionMode: 'yolo',
                model: controller.getModel() ?? undefined,
                modelRevision: controller.getRevision()
            }, 'p-reconnect-2')

            await vi.waitFor(() => expect(harness.prompts).toHaveLength(4))
            expect(controller.getModel()).toBe('model-c')
            expect(syncedModel).toBe('model-c')
            expect(harness.setModelCalls).toEqual([
                { sessionId: 'hermes-session-1', model: 'model-b' },
                { sessionId: 'hermes-session-1', model: 'model-c' },
                { sessionId: 'hermes-session-1', model: 'model-c' }
            ])

            // 3. Transient failure resetting to Default (null) recovers and keeps both prompts on Default (model-a).
            let modelAFailuresRemaining = 1
            harness.rejectModels = (model) => {
                if (model === 'model-a' && modelAFailuresRemaining > 0) {
                    modelAFailuresRemaining -= 1
                    return true
                }
                return false
            }
            const revDefault = controller.applyConfigModel(null)
            session.queue.push('default retry prompt 1', {
                permissionMode: 'default',
                model: null,
                modelRevision: revDefault
            }, 'p-default-1')
            await vi.waitFor(() => expect(modelAFailuresRemaining).toBe(0))
            session.queue.push('default retry prompt 2', {
                permissionMode: 'default',
                model: controller.getModel(),
                modelRevision: controller.getRevision()
            }, 'p-default-2')

            await vi.waitFor(() => expect(harness.prompts).toHaveLength(6))
            expect(controller.getModel()).toBeNull()
            expect(syncedModel).toBeNull()
            expect(harness.setModelCalls).toEqual([
                { sessionId: 'hermes-session-1', model: 'model-b' },
                { sessionId: 'hermes-session-1', model: 'model-c' },
                { sessionId: 'hermes-session-1', model: 'model-c' },
                { sessionId: 'hermes-session-1', model: 'model-a' }
            ])
        } finally {
            harness.rejectModels = null
            session.queue.close()
            await running
        }
    })

    it('treats model_switch_cancelled as settled without timer retries while keeping prompts cancellable', async () => {
        harness.modelsMetadata = {
            availableModels: [
                { modelId: 'model-a', name: 'Model A' },
                { modelId: 'model-guarded', name: 'Guarded' },
                { modelId: 'model-b', name: 'Model B' }
            ],
            currentModelId: 'model-a'
        }
        const controller = createHermesModelPreferenceController('model-a', () => {})
        let guardedAttempts = 0

        const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
        const launcher = new HermesRemoteLauncher(session as never, {
            initialModelRevision: controller.getRevision(),
            modelRetryDelayMs: 25,
            getModelPreference: () => ({
                model: controller.getModel(),
                revision: controller.getRevision()
            })
        })
        const running = launcher.launch()
        try {
            await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
            harness.backend!.setModel.mockImplementation(async (sessionId: string, model: string) => {
                if (model === 'model-guarded') {
                    guardedAttempts += 1
                    throw Object.assign(new Error('Model switch cancelled by user'), {
                        data: { code: 'model_switch_cancelled' }
                    })
                }
                harness.setModelCalls.push({ sessionId, model })
            })

            const revGuarded = controller.applyConfigModel('model-guarded')
            session.queue.push('guarded prompt', {
                permissionMode: 'default',
                model: 'model-guarded',
                modelRevision: revGuarded
            }, 'p-declined')

            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('Hermes model switch to model-guarded was cancelled')
            }))
            expect(guardedAttempts).toBe(1)

            // Wait several retry intervals: a declined confirmation must NOT re-prompt on a timer.
            await new Promise((resolve) => setTimeout(resolve, 120))
            expect(guardedAttempts).toBe(1)
            expect(harness.prompts).toHaveLength(0)

            // Prompt remains cancellable, and selecting another model later dispatches cleanly.
            expect(session.queue.cancelByLocalId('p-declined')).toBe(true)
            launcher.notifyQueueChanged()

            const revB = controller.applyConfigModel('model-b')
            launcher.notifyModelPreferenceChanged()
            session.queue.push('prompt on model-b', {
                permissionMode: 'default',
                model: 'model-b',
                modelRevision: revB
            }, 'p-after-decline')

            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            expect(guardedAttempts).toBe(1)
            expect(harness.setModelCalls).toEqual([{ sessionId: 'hermes-session-1', model: 'model-b' }])
            expect(harness.prompts[0]).toEqual([{ type: 'text', text: 'prompt on model-b' }])
        } finally {
            session.queue.close()
            await running
        }
    })

    it('preserves the named custom provider when resetting to Default after ACP reported a generic initial custom:<model>', async () => {
        const tempDir = mkdtempSync(join(tmpdir(), 'hermes-default-reset-'))
        const configPath = join(tempDir, 'config.yaml')
        writeFileSync(configPath, `
model:
  provider: Local Lab
  default: qwen-plus
providers:
  Local Lab:
    models:
      - qwen-plus
  backup:
    models:
      - deepseek-v3
`, 'utf8')

        try {
            // ACP reports generic `custom:qwen-plus`, which the catalog qualifies to `custom:local-lab:qwen-plus`.
            harness.modelsMetadata = {
                availableModels: [{ modelId: 'custom:qwen-plus', name: 'qwen-plus' }],
                currentModelId: 'custom:qwen-plus'
            }

            const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
            const launcher = new HermesRemoteLauncher(session as never, { configPath })
            const running = launcher.launch()
            try {
                await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
                session.queue.push('switch to backup provider', {
                    permissionMode: 'default',
                    model: 'custom:backup:deepseek-v3',
                    modelRevision: 1
                })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

                session.queue.push('reset to Default', {
                    permissionMode: 'default',
                    model: null,
                    modelRevision: 2
                })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

                expect(harness.setModelCalls).toEqual([
                    { sessionId: 'hermes-session-1', model: 'custom:backup:deepseek-v3' },
                    { sessionId: 'hermes-session-1', model: 'custom:local-lab:qwen-plus' }
                ])
            } finally {
                session.queue.close()
                await running
            }
        } finally {
            rmSync(tempDir, { recursive: true, force: true })
        }
    })

    it('preserves a legacy custom_providers session model as the Default reset target when machine default points elsewhere', async () => {
        const tempDir = mkdtempSync(join(tmpdir(), 'hermes-legacy-default-'))
        const configPath = join(tempDir, 'config.yaml')
        writeFileSync(configPath, `
model:
  provider: magpie
  default: magpie-default
providers:
  magpie:
    models:
      - magpie-default
custom_providers:
  - name: Local Lab
    base_url: http://127.0.0.1:8080/v1
    model: qwen-plus
`, 'utf8')

        try {
            harness.modelsMetadata = {
                availableModels: [
                    { modelId: 'custom:local-lab:qwen-plus', name: 'qwen-plus', description: 'Provider: Local Lab • current' }
                ],
                currentModelId: 'custom:local-lab:qwen-plus'
            }

            const { session, handlers } = createSessionWithBatches([], {
                sessionId: 'hermes-legacy-session-1',
                keepQueueOpen: true
            })
            const launcher = new HermesRemoteLauncher(session as never, { configPath })
            const running = launcher.launch()
            try {
                await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
                session.queue.push('switch to machine default provider', {
                    permissionMode: 'default',
                    model: 'custom:magpie:magpie-default',
                    modelRevision: 1
                })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

                session.queue.push('reset back to legacy provider Default', {
                    permissionMode: 'default',
                    model: null,
                    modelRevision: 2
                })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

                expect(harness.setModelCalls).toEqual([
                    { sessionId: 'hermes-legacy-session-1', model: 'custom:magpie:magpie-default' },
                    { sessionId: 'hermes-legacy-session-1', model: 'custom:local-lab:qwen-plus' }
                ])
            } finally {
                session.queue.close()
                await running
            }
        } finally {
            rmSync(tempDir, { recursive: true, force: true })
        }
    })

    it('rejects empty successful ACP session/load responses on startup, reconnect, and real AcpSdkBackend', async () => {
        harness.loadSessionResponse = {}
        const { session: emptyStartupSession } = createSessionWithBatches([], { sessionId: 'deleted-hermes-id' })
        await expect(new HermesRemoteLauncher(emptyStartupSession as never).launch()).rejects.toThrow(
            'empty session/load response'
        )
        expect(emptyStartupSession.onSessionFound).not.toHaveBeenCalled()
        expect(emptyStartupSession.client.emitSessionReady).not.toHaveBeenCalled()
        expect(emptyStartupSession.sendSessionEvent).toHaveBeenCalledWith({
            type: 'message',
            message: expect.stringContaining('Hermes resume failed:')
        })

        // Reconnect must also reject empty session/load results.
        harness.loadSessionResponse = { modes: { currentModeId: 'default', availableModes: [] } }
        const { session: reconnectSession } = createSessionWithBatches([['first', { permissionMode: 'default' }]], {
            keepQueueOpen: true
        })
        const running = new HermesRemoteLauncher(reconnectSession as never).launch()
        await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
        harness.backend!.setMode.mockRejectedValueOnce(new Error('ACP transport is closed'))
        harness.loadSessionResponse = null
        reconnectSession.queue.push('reconnect fail', { permissionMode: 'yolo' })
        await expect(running).rejects.toThrow('empty session/load response')
        expect(harness.prompts).toHaveLength(1)

        // End-to-end check against real AcpSdkBackend returning `{}` for session/load.
        const realBackend = new AcpSdkBackend({ command: 'hermes', args: ['acp'] })
        const internal = realBackend as unknown as {
            transport: { sendRequest: () => Promise<unknown>; close: () => Promise<void> } | null
            activeSessionId: string | null
        }
        const retryOptions = (AcpSdkBackend as unknown as { INIT_RETRY_OPTIONS: { maxAttempts: number } }).INIT_RETRY_OPTIONS
        const origMaxAttempts = retryOptions.maxAttempts
        retryOptions.maxAttempts = 1
        internal.transport = {
            sendRequest: async () => ({}),
            close: async () => {}
        }
        try {
            await expect(realBackend.loadSession({
                sessionId: 'deleted-hermes-id',
                cwd: '/tmp/project',
                mcpServers: [],
                validateResponse: (res) => validateHermesLoadSessionResponse(res, 'deleted-hermes-id')
            })).rejects.toThrow('empty session/load response')
            expect(internal.activeSessionId).toBeNull()
        } finally {
            retryOptions.maxAttempts = origMaxAttempts
            await realBackend.disconnect()
        }
    })

    it('keeps named provider identity when switching from a second provider back to the default provider with the same model name', async () => {
        const tempDir = mkdtempSync(join(tmpdir(), 'hermes-switch-'))
        const configPath = join(tempDir, 'config.yaml')
        writeFileSync(configPath, `
model:
  provider: magpie
  default: qwen-plus
providers:
  magpie:
    models:
      - qwen-plus
  backup:
    models:
      - qwen-plus
`, 'utf8')

        try {
            const actualConfigured = await vi.importActual<typeof import('./utils/hermesConfiguredModels')>(
                './utils/hermesConfiguredModels'
            )
            harness.configuredModelsResolver = (currentModelId, acpModels) =>
                actualConfigured.resolveHermesConfigModels(
                    configPath,
                    currentModelId,
                    acpModels as Parameters<typeof actualConfigured.resolveHermesConfigModels>[2]
                )
            harness.modelsMetadata = {
                availableModels: [],
                currentModelId: 'custom:magpie:qwen-plus'
            }

            const { session, handlers } = createSessionWithBatches([], { keepQueueOpen: true })
            const running = new HermesRemoteLauncher(session as never).launch()
            try {
                await vi.waitFor(() => expect(handlers.has(RPC_METHODS.ListHermesModels)).toBe(true))
                const catalog = await handlers.get(RPC_METHODS.ListHermesModels)!() as {
                    success: boolean
                    availableModels: Array<{ modelId: string; name?: string }>
                    currentModelId: string | null
                }
                expect(catalog.success).toBe(true)
                expect(catalog.availableModels.map((m) => m.modelId)).toEqual([
                    'custom:magpie:qwen-plus',
                    'custom:backup:qwen-plus'
                ])
                expect(catalog.currentModelId).toBe('custom:magpie:qwen-plus')

                session.queue.push('use backup', {
                    permissionMode: 'default',
                    model: catalog.availableModels[1]!.modelId,
                    modelRevision: 1
                })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))

                session.queue.push('back to default named provider', {
                    permissionMode: 'default',
                    model: catalog.availableModels[0]!.modelId,
                    modelRevision: 2
                })
                await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))

                expect(harness.setModelCalls).toEqual([
                    { sessionId: 'hermes-session-1', model: 'custom:backup:qwen-plus' },
                    { sessionId: 'hermes-session-1', model: 'custom:magpie:qwen-plus' }
                ])
            } finally {
                session.queue.close()
                await running
            }
        } finally {
            rmSync(tempDir, { recursive: true, force: true })
        }
    })

    it('lets an explicit /model command wake and recover a prompt held after a declined model switch while preserving normal FIFO order outside recovery', async () => {
        const { session } = createSessionWithBatches([], { keepQueueOpen: true })
        const consumedLocalIds: string[] = []
        session.queue.onBatchConsumed = (ids) => {
            consumedLocalIds.push(...ids)
        }
        let setModelCalls = 0
        const syncedModels: Array<{ model: string | null; revision: number | undefined }> = []
        const launcher = new HermesRemoteLauncher(session as never, {
            initialModelRevision: 0,
            modelRetryDelayMs: 25,
            onModelChanged: (model, revision) => {
                syncedModels.push({ model, revision })
            }
        })
        const running = launcher.launch()

        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            harness.backend!.setModel.mockImplementation(async (sid: string, model: string) => {
                setModelCalls += 1
                harness.setModelCalls.push({ sessionId: sid, model })
                if (model === 'custom:magpie:declined') {
                    throw new Error('model_switch_cancelled: user declined confirmation')
                }
            })

            // 1. Outside recovery, normal prompt followed by `/model` runs in strict FIFO order.
            session.queue.push('first normal prompt', { permissionMode: 'default', modelRevision: 0 }, 'p-normal-1')
            session.queue.pushIsolated('/model custom:magpie:first-slash', { permissionMode: 'default', modelRevision: 0 }, 's-normal-1')
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(1))
            await vi.waitFor(() => expect(setModelCalls).toBe(1))
            expect(consumedLocalIds).toEqual(['p-normal-1', 's-normal-1'])

            // 2. Enqueue a prompt whose model switch is declined (settled rejection -> held indefinitely).
            session.queue.push('held mobile prompt', {
                permissionMode: 'default',
                model: 'custom:magpie:declined',
                modelRevision: 1
            }, 'p-held-mobile')
            await vi.waitFor(() => expect(setModelCalls).toBe(2))
            await new Promise((resolve) => setTimeout(resolve, 80))
            expect(harness.prompts).toHaveLength(1)

            // 3. Send `/model` behind the held prompt: it wakes recovery, switches to the target model,
            // and then dispatches the held prompt on that model.
            session.queue.pushIsolated('/model custom:magpie:recovered-via-slash', {
                permissionMode: 'default',
                model: 'custom:magpie:declined',
                modelRevision: 1
            }, 's-recover-mobile')

            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            expect(harness.setModelCalls.slice(-2)).toEqual([
                { sessionId: 'hermes-session-1', model: 'custom:magpie:declined' },
                { sessionId: 'hermes-session-1', model: 'custom:magpie:recovered-via-slash' }
            ])
            expect(harness.prompts[1]).toEqual([{ type: 'text', text: 'held mobile prompt' }])
            expect(consumedLocalIds).toEqual([
                'p-normal-1',
                's-normal-1',
                's-recover-mobile',
                'p-held-mobile'
            ])
            expect(syncedModels.at(-1)).toEqual({
                model: 'custom:magpie:recovered-via-slash',
                revision: 1
            })
        } finally {
            session.queue.close()
            await running
        }
    })

    it('normalizes standalone /compress and /compact commands to match the connected Hermes ACP server catalog', async () => {
        const { normalizeHermesCompressionSlashCommand } = await import('./hermesRemoteLauncher')
        expect(normalizeHermesCompressionSlashCommand('/compress')).toBe('/compress')
        expect(normalizeHermesCompressionSlashCommand('/compact')).toBe('/compress')
        expect(normalizeHermesCompressionSlashCommand('/compact focus on tests', [{ name: 'compress' }])).toBe('/compress focus on tests')
        expect(normalizeHermesCompressionSlashCommand('/compress', [{ name: 'compact' }])).toBe('/compact')
        expect(normalizeHermesCompressionSlashCommand('/compress\nextra line', [{ name: 'compact' }])).toBe('/compress\nextra line')

        const { session } = createSessionWithBatches([], { keepQueueOpen: true })
        const running = new HermesRemoteLauncher(session as never).launch()
        try {
            await vi.waitFor(() => expect(harness.backend).not.toBeNull())
            ;(harness.backend as unknown as {
                getAvailableCommands?: () => Array<{ name: string }>
            }).getAvailableCommands = () => [{ name: 'compress' }]

            session.queue.pushIsolated('/compress', { permissionMode: 'default' }, 'cmd-compress')
            session.queue.pushIsolated('/compact', { permissionMode: 'default' }, 'cmd-compact')
            await vi.waitFor(() => expect(harness.prompts).toHaveLength(2))
            expect(harness.prompts).toEqual([
                [{ type: 'text', text: '/compress' }],
                [{ type: 'text', text: '/compress' }]
            ])
        } finally {
            session.queue.close()
            await running
        }
    })
})
