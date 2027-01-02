import * as shutdown from '@/modules/common/remote/settleAcpLauncherShutdown'
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createGrokBackend } from './utils/grokBackend'
import { expectAcpKill } from '@/test/expectAcpKill'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { GrokMode } from './types'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'

const harness = vi.hoisted(() => ({
    setModels: [] as Array<{ sessionId: string; modelId: string; flavor?: string }>,
    setModes: [] as Array<{ sessionId: string; modeId: string }>,
    prompts: [] as unknown[][],
    backends: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
    deferSetModel: null as null | Promise<void>,
    autoCommandAvailable: true,
    stderrHandler: null as null | ((error: { message: string; raw: string }) => void),
    sessionInfoUpdateHandler: null as null | ((update: { title?: string | null }) => void),
    nativeTitle: null as string | null,
    nativeTitleSent: false,
    loadSessionCalls: [] as string[],
    loadSessionError: null as Error | null,
    newSessionCalls: 0,
    pendingApproval: false,
    extensionCalls: [] as Array<{ method: string; params: unknown; options?: { timeoutMs?: number } }>,
    interject: null as null | ((params: unknown) => unknown),
    promptInFlight: false,
    beforeSteerOpen: null as null | (() => Promise<void>),
    afterSteerClose: null as null | (() => Promise<void>),
}))

vi.mock('./utils/grokBackend', async (importOriginal) => ({
    isGrokToolErrorDiagnostic: (await importOriginal<typeof import('./utils/grokBackend')>()).isGrokToolErrorDiagnostic,
    createGrokBackend: vi.fn(() => {
        const backend = {
            initialize: vi.fn(async () => {}),
            registerExtensionRequestHandler: vi.fn(),
            flushPendingMessageBuffers: vi.fn(async () => {}),
            flushPendingMessageBuffersInOrder: vi.fn(async (after?: () => unknown) => after?.()),
            openIdleMessageHandler: vi.fn(),
            newSession: vi.fn(async () => {
                harness.newSessionCalls += 1
                return 'grok-new-session'
            }),
            loadSession: vi.fn(async (params: { sessionId: string }) => {
                harness.loadSessionCalls.push(params.sessionId)
                if (harness.loadSessionError) {
                    throw harness.loadSessionError
                }
                return params.sessionId
            }),
            setModel: vi.fn(async (sessionId: string, modelId: string, opts?: { flavor?: string }) => {
                harness.setModels.push({ sessionId, modelId, flavor: opts?.flavor })
                if (modelId === 'grok-b' && harness.deferSetModel) await harness.deferSetModel
            }),
        setMode: vi.fn(async (sessionId: string, modeId: string) => {
            harness.setModes.push({ sessionId, modeId })
        }),
        prompt: vi.fn(async (_sessionId: string, content: unknown[]) => {
            harness.prompts.push(content)
            if (harness.nativeTitle !== null && !harness.nativeTitleSent) {
                harness.nativeTitleSent = true
                harness.sessionInfoUpdateHandler?.({ title: harness.nativeTitle })
            }
            if (harness.prompts.length === 1) {
                harness.stderrHandler?.({
                    message: 'status=402 Payment Required model_id=grok-build spending-limit',
                    raw: 'status=402 Payment Required model_id=grok-build spending-limit'
                })
            }
        }),
        cancelPrompt: vi.fn(async () => {}),
        respondToPermission: vi.fn(async () => {}),
        onStderrError: vi.fn((handler) => { harness.stderrHandler = handler }),
        setSessionInfoUpdateListener: vi.fn((handler) => { harness.sessionInfoUpdateHandler = handler }),
        onPermissionRequest: vi.fn(),
        disconnect: vi.fn(async () => {}),
        getSessionModelsMetadata: vi.fn(() => ({
            availableModels: [{ modelId: 'grok-a' }, { modelId: 'grok-b' }],
            currentModelId: 'grok-a'
        })),
        getThoughtLevelConfigOption: vi.fn(() => ({
            id: 'x.ai/reasoning-effort',
            currentValue: 'low',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]
        })),
        hasAvailableCommand: vi.fn((_sessionId: string, command: string) => (
            command === 'auto' && harness.autoCommandAvailable
        )),
        isPromptRequestInFlight: vi.fn(() => harness.promptInFlight),
        sendExtensionRequest: vi.fn(async (method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }) => {
            harness.extensionCalls.push({ method, params, options })
            if (method === '_x.ai/interject') {
                if (harness.interject) return await harness.interject(params)
                return { status: 'queued' }
            }
            throw new Error(`extension ${method} not mocked`)
        })
        }
        harness.backends.push(backend)
        return backend
    }),
    formatGrokError: (error: unknown) => error instanceof Error ? error.message : String(error),
    isGrokBuildAuxiliaryQuotaError: (value: string, activeModel?: string | null) => (
        activeModel !== 'grok-build'
        && value.includes('402 Payment Required')
        && value.includes('model_id=grok-build')
    )
}))

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: vi.fn(async () => ({ server: { stop: () => {} }, mcpServers: {} }))
}))
vi.mock('./utils/permissionHandler', () => ({
    GrokPermissionHandler: class {
        async cancelAll(): Promise<void> {}
        hasPendingRequests(): boolean { return harness.pendingApproval }
    }
}))
vi.mock('@/ui/ink/GrokDisplay', () => ({ GrokDisplay: () => null }))
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() }
}))

import { grokRemoteLauncher, GrokRemoteLauncher } from './grokRemoteLauncher'
import { ACP_INDETERMINATE_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport'

function createSession(keepQueueOpen = false) {
    const queue = new MessageQueue2<GrokMode>((mode) => JSON.stringify(mode))
    if (!keepQueueOpen) {
        queue.pushIsolated('first', { permissionMode: 'default', model: 'grok-a', effort: 'low' })
        queue.push('second', { permissionMode: 'default', model: 'grok-b', effort: 'medium' })
        queue.close()
    }
    const rpcHandlers = new Map<string, (payload?: unknown) => unknown>()
    const session = {
        setKillHandler: vi.fn(),
        path: '/tmp/grok-test',
        logPath: '/tmp/grok-test/test.log',
        client: {
            rpcHandlerManager: {
                registerHandler(method: string, handler: (payload?: unknown) => unknown) { rpcHandlers.set(method, handler) }
            },
            updateMetadata: vi.fn(),
            getMetadata: vi.fn(() => null),
            updateAgentState: vi.fn(),
            setSteerDeliveryState: vi.fn(async (_ids?: string[], _state?: 'queued' | 'dispatching') => true),
            emitMessagesConsumed: vi.fn(),
            emitSteerIndeterminate: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        },
        queue,
        sessionId: null as string | null,
        thinking: false,
        getPermissionMode: () => 'default' as const,
        registerExistingNativeSession(id: string) { session.sessionId = id },
        setModel: vi.fn(),
        setEffort: vi.fn(),
        setPermissionMode: vi.fn(),
        pushKeepAlive: vi.fn(),
        onThinkingChange(thinking: boolean) { session.thinking = thinking },
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn()
    }
    return { session, rpcHandlers }
}

function createPermissionSession(modes: GrokMode['permissionMode'][]) {
    const { session, rpcHandlers } = createSession()
    session.queue.reset()
    modes.forEach((permissionMode, index) => {
        session.queue.push(`permission-${index + 1}`, {
            permissionMode,
            model: 'grok-a',
            effort: 'low'
        })
    })
    session.queue.close()
    return { session, rpcHandlers }
}

describe('grokRemoteLauncher runtime config', () => {


    it.each(['initialize', 'loadSession'] as const)('disconnects during a stalled %s', async (phase) => {
        const { session } = createSession(true)
        session.sessionId = 'resume-me'
        const blocked = Promise.withResolvers<never>()
        void blocked.promise.catch(() => undefined)
        const entered = vi.fn()
        const disconnect = vi.fn(async () => { blocked.reject(new Error('stopped during startup')) })
        const create = vi.mocked(createGrokBackend)
        const factory = create.getMockImplementation()!
        create.mockImplementationOnce((...args) => {
            const backend = factory(...args)
            vi.mocked(backend[phase]).mockImplementation(async () => {
                entered()
                return blocked.promise
            })
            vi.mocked(backend.disconnect).mockImplementation(disconnect)
            return backend
        })
        const running = grokRemoteLauncher(session as never, {})
        const failure = running.catch(() => undefined)
        try {
            await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
            const killing = (session.setKillHandler.mock.calls[0][0] as () => Promise<void>)()
            void killing.catch(() => undefined)
            await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce(), { timeout: 350 })
            await expect(killing).resolves.toBeUndefined()
            await expect(running).resolves.toBe('exit')
        } finally {
            blocked.reject(new Error('test cleanup'))
            session.queue.close()
            await failure
        }
    })

    it('does not start the backend after a kill during bridge setup', async () => {
        const { session } = createSession(true)
        const bridge = Promise.withResolvers<Awaited<ReturnType<typeof buildHapiMcpBridge>>>()
        vi.mocked(buildHapiMcpBridge).mockReturnValueOnce(bridge.promise)
        const before = vi.mocked(createGrokBackend).mock.calls.length
        const running = grokRemoteLauncher(session as never, {})
        const stop = vi.fn()
        try {
            const killing = (session.setKillHandler.mock.calls[0][0] as () => Promise<void>)()
            bridge.resolve({ server: { stop, url: 'http://localhost' }, mcpServers: {} })
            await killing
            expect(createGrokBackend).toHaveBeenCalledTimes(before)
            expect(stop).toHaveBeenCalledOnce()
            await expect(running).resolves.toBe('exit')
        } finally {
            session.queue.close()
            await running
        }
    })

    it.each(['rejects', 'hangs'] as const)('settles kill when disconnect %s', async (outcome) => {
        const { session } = createSession(true)
        const waiting = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        const failure = running.catch(() => undefined)
        const disconnect = Promise.withResolvers<void>()
        try {
            await vi.waitFor(() => expect(waiting).toHaveBeenCalled())
            const backend = harness.backends.at(-1)!
            backend.disconnect.mockReturnValue(disconnect.promise)
            const kill = session.setKillHandler.mock.calls[0][0] as () => Promise<void>
            vi.useFakeTimers()
            const settled = vi.fn()
            const killing = kill().then(settled)
            void killing.catch(() => undefined)
            if (outcome === 'rejects') disconnect.reject(new Error('disconnect failed'))
            await vi.advanceTimersByTimeAsync(5_000)
            expect(settled).toHaveBeenCalledOnce()
            expect(backend.disconnect).toHaveBeenCalledOnce()
        } finally {
            vi.useRealTimers()
            disconnect.resolve()
            session.queue.close()
            await failure
        }
    })

    it('ends an active prompt and wins over a pending switch to local', async () => {
        const { session, rpcHandlers } = createSession(true)
        const waiting = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        const prompt = Promise.withResolvers<void>()
        const settle = vi.spyOn(shutdown, 'settleAcpLauncherShutdown')
        const switching = Promise.withResolvers<void>()
        try {
            await vi.waitFor(() => expect(waiting).toHaveBeenCalled())
            const backend = harness.backends.at(-1)!
            backend.prompt.mockReturnValue(prompt.promise)
            backend.cancelPrompt.mockReturnValueOnce(switching.promise)
            backend.disconnect.mockImplementation(async () => { prompt.reject(new Error('ACP transport closed')) })
            session.queue.push('active', { permissionMode: 'default', model: 'grok-a', effort: 'low' })
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce())
            const switchToLocal = rpcHandlers.get(RPC_METHODS.Switch)!
            const switched = switchToLocal()
            const kill = session.setKillHandler.mock.calls[0][0] as () => Promise<void>
            await kill()
            switching.resolve()
            await switched
            // Check the base loop result before launch() applies its final shutdown guard.
            await expect(settle.mock.calls[0][0].running).resolves.toBe('exit')
            await expect(running).resolves.toBe('exit')
            expect(session.sendSessionEvent).not.toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('prompt failed')
            })
        } finally {
            settle.mockRestore()
            switching.resolve()
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('waits for one backend disconnect when killed', async () => {
        const { session } = createSession(true)
        const setKillHandler = vi.spyOn(session, 'setKillHandler')
        const waitForMessage = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        try {
            await vi.waitFor(() => expect(waitForMessage).toHaveBeenCalled())
            expect(setKillHandler).toHaveBeenCalled()
            const backend = harness.backends.at(-1)!
            await expectAcpKill(setKillHandler.mock.calls[0][0] as () => Promise<void>, vi.mocked(backend.disconnect), running)
        } finally {
            session.queue.close()
            await running
        }
    })
    afterEach(() => {
        harness.setModels = []
        harness.setModes = []
        harness.prompts = []
        harness.stderrHandler = null
        harness.sessionInfoUpdateHandler = null
        harness.nativeTitle = null
        harness.nativeTitleSent = false
        harness.autoCommandAvailable = true
        harness.loadSessionCalls = []
        harness.loadSessionError = null
        harness.newSessionCalls = 0
        harness.pendingApproval = false
        harness.extensionCalls = []
        harness.interject = null
        harness.promptInFlight = false
        harness.beforeSteerOpen = null
        harness.afterSteerClose = null
    })

    it('switches model and effort between turns and exposes session catalogs', async () => {
        const { session, rpcHandlers } = createSession()
        const discovered: unknown[] = []

        await grokRemoteLauncher(session as never, {
            model: 'grok-a',
            effort: 'low',
            onConfigDiscovered: (config) => discovered.push(config)
        })

        expect(discovered).toEqual([{ model: 'grok-a', effort: 'low' }])
        expect(harness.setModels).toEqual([
            { sessionId: 'grok-new-session', modelId: 'grok-b', flavor: 'grok' }
        ])
        expect(harness.setModes).toEqual([
            { sessionId: 'grok-new-session', modeId: 'medium' }
        ])
        expect(harness.prompts).toHaveLength(3)
        expect(session.sendSessionEvent).not.toHaveBeenCalledWith(expect.objectContaining({
            message: expect.stringContaining('402 Payment Required')
        }))
        expect(JSON.stringify(harness.prompts[0])).toContain('/always-approve off')
        expect(JSON.stringify(harness.prompts[1])).toContain('hapi_change_title')
        expect(JSON.stringify(harness.prompts[1])).toContain('$name')
        expect(JSON.stringify(harness.prompts[1])).toContain('skill_lookup')
        expect(JSON.stringify(harness.prompts[2])).not.toContain('hapi_change_title')
        expect(JSON.stringify(harness.prompts[2])).not.toContain('skill_lookup')
        expect(await rpcHandlers.get('listGrokModels')?.()).toMatchObject({ success: true, currentModelId: 'grok-a' })
        expect(await rpcHandlers.get('listGrokReasoningEffortOptions')?.()).toMatchObject({ success: true, currentValue: 'low' })
    })

    it('keeps Grok tool_error stderr diagnostics out of the chat', async () => {
        const { session } = createSession(true)
        const running = grokRemoteLauncher(session as never, {})
        try {
            await vi.waitFor(() => expect(harness.stderrHandler).not.toBeNull())
            const diagnostic = '[2m2026-11-27T07:00:00.000000Z[0m [31mERROR[0m tool_error file not_found'
            // The transport classifies by substring, so the message can differ from the raw line.
            harness.stderrHandler?.({ message: 'Model not found.', raw: diagnostic })
            harness.stderrHandler?.({ message: 'ERROR stream failed', raw: 'ERROR stream failed' })

            expect(session.sendSessionEvent).not.toHaveBeenCalledWith({ type: 'message', message: 'Model not found.' })
            expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'message', message: 'ERROR stream failed' })
        } finally {
            session.queue.close()
            await running
        }
    })

    it('shows a turn Grok starts by itself and marks its end (#2930)', async () => {
        const { session } = createSession(true)
        const waiting = vi.spyOn(session.queue, 'waitForMessagesAndGetAsString')
        const running = grokRemoteLauncher(session as never, {})
        try {
            await vi.waitFor(() => expect(waiting).toHaveBeenCalled())
            const backend = harness.backends.at(-1)!
            const handler = (method: string) => backend.registerExtensionRequestHandler.mock.calls
                .find(([name]) => name === method)![1] as (params: unknown) => Promise<unknown>
            await handler('_x.ai/queue/changed')({ sessionId: 's', entries: [], runningPromptId: 'remote-turn-1', runningKind: 'prompt' })
            expect(session.thinking).toBe(true)
            await handler('_x.ai/session_notification')({ sessionId: 's', update: { sessionUpdate: 'turn_completed', prompt_id: 'task-completed-1' } })
            expect(backend.flushPendingMessageBuffersInOrder).toHaveBeenCalled()
            expect(session.thinking).toBe(false)
            expect(session.sendSessionEvent).toHaveBeenCalledWith({ type: 'ready' })
        } finally {
            session.queue.close()
            await running
        }
    })

    it('does not fall back to newSession when a fork child cannot load its native id', async () => {
        const { session } = createSession()
        session.sessionId = 'grok-forked-native'
        vi.mocked(session.client.getMetadata).mockReturnValue({ forkedFrom: 'parent-session' } as never)
        harness.loadSessionError = new Error('session/load rejected')

        await expect(grokRemoteLauncher(session as never, {
            model: 'grok-a',
            effort: 'low'
        })).rejects.toThrow(/session\/load rejected/)

        expect(harness.loadSessionCalls).toEqual(['grok-forked-native'])
        expect(harness.newSessionCalls).toBe(0)
    })

    it('uses Grok slash commands to enter and leave Auto permission mode without model turns', async () => {
        const { session } = createPermissionSession(['auto', 'default'])

        await grokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })

        expect(harness.prompts.map((prompt) => JSON.stringify(prompt))).toEqual([
            expect.stringContaining('/auto'),
            expect.stringContaining('permission-1'),
            expect.stringContaining('/always-approve off'),
            expect.stringContaining('permission-2')
        ])
    })

    it('requeues the hub-ACKed batch when a plain Stop lands during the queued model apply', async () => {
        const queue = new MessageQueue2<GrokMode>((mode) => JSON.stringify(mode))
        queue.push('first', { permissionMode: 'default', model: 'grok-b', effort: 'low' }, 'id-first')
        const rpcHandlers = new Map<string, () => unknown>()
        const session = {
            setKillHandler: vi.fn(),
            path: '/tmp/grok-test',
            logPath: '/tmp/grok-test/test.log',
            client: {
                rpcHandlerManager: {
                    registerHandler(method: string, handler: () => unknown) { rpcHandlers.set(method, handler) }
                },
                updateMetadata: vi.fn(),
                getMetadata: vi.fn(() => null),
                updateAgentState: vi.fn(),
                sendAgentMessage: vi.fn(),
                sendSessionEvent: vi.fn(),
                sendClaudeSessionMessage: vi.fn()
            },
            queue,
            sessionId: null as string | null,
            thinking: false,
            getPermissionMode: () => 'default' as const,
            registerExistingNativeSession(id: string) { session.sessionId = id },
            setModel: vi.fn(),
            setEffort: vi.fn(),
            setPermissionMode: vi.fn(),
            onThinkingChange(thinking: boolean) { session.thinking = thinking },
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn()
        }
        let releaseModel!: () => void
        harness.deferSetModel = new Promise<void>(resolve => { releaseModel = resolve })
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        const launcher = new GrokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })
        const launchPromise = launcher.launch()
        let releaseCancel: (() => void) | undefined
        try {
            await vi.waitFor(() => expect(harness.setModels.some(entry => entry.modelId === 'grok-b')).toBe(true))
            const backend = harness.backends.at(-1)!
            backend.cancelPrompt.mockImplementationOnce(() => new Promise<void>(resolve => { releaseCancel = resolve }))
            const stop = rpcHandlers.get(RPC_METHODS.Abort)!() as Promise<unknown>
            await vi.waitFor(() => expect(releaseCancel).toBeTypeOf('function'))
            releaseModel()
            await new Promise<void>(resolve => setImmediate(resolve))
            await new Promise<void>(resolve => setImmediate(resolve))
            // The permission-mode sync may emit its own synthetic prompt; only
            // the queued user turn counts here (the title instruction prefix
            // is prepended at dispatch).
            const userPrompts = harness.prompts.filter(prompt => (prompt[0] as { text?: string })?.text?.endsWith('first'))
            // The batch was dequeued but never hub-ACKed (the ACK is deferred
            // to the dispatch commit); the Stop must preserve it behind the
            // in-flight teardown instead of dispatching a cancelled turn.
            expect(userPrompts).toHaveLength(0)
            expect(consumed).not.toHaveBeenCalled()
            releaseCancel?.()
            await stop
            await vi.waitFor(() => expect(harness.prompts.filter(prompt => (prompt[0] as { text?: string })?.text?.endsWith('first'))).toHaveLength(1))
            expect(consumed).toHaveBeenCalledExactlyOnceWith(['id-first'])
            queue.close()
            await launchPromise
        } finally {
            releaseModel?.()
            releaseCancel?.()
            queue.close()
            await launchPromise.catch(() => {})
        }
    })

    it('an idle switch teardown does not consume a newly arrived row', async () => {
        const queue = new MessageQueue2<GrokMode>((mode) => JSON.stringify(mode))
        const consumed = vi.fn()
        queue.onBatchConsumed = consumed
        const rpcHandlers = new Map<string, () => unknown>()
        const session = {
            setKillHandler: vi.fn(),
            path: '/tmp/grok-test',
            logPath: '/tmp/grok-test/test.log',
            client: {
                rpcHandlerManager: {
                    registerHandler(method: string, handler: () => unknown) { rpcHandlers.set(method, handler) }
                },
                updateMetadata: vi.fn(),
                getMetadata: vi.fn(() => null),
                updateAgentState: vi.fn(),
                sendAgentMessage: vi.fn(),
                sendSessionEvent: vi.fn(),
                sendClaudeSessionMessage: vi.fn()
            },
            queue,
            sessionId: null as string | null,
            thinking: false,
            getPermissionMode: () => 'default' as const,
            registerExistingNativeSession(id: string) { session.sessionId = id },
            setModel: vi.fn(),
            setEffort: vi.fn(),
            setPermissionMode: vi.fn(),
            onThinkingChange(thinking: boolean) { session.thinking = thinking },
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn()
        }
        const launcher = new GrokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })
        const launchPromise = launcher.launch().catch((error: unknown) => error)
        let releaseCancel: (() => void) | undefined
        try {
            // Wait until the loop is parked: the Switch handler is registered
            // immediately before the drain loop starts.
            await vi.waitFor(() => expect(rpcHandlers.has(RPC_METHODS.Switch)).toBe(true))
            const backend = harness.backends.at(-1)!
            backend.cancelPrompt.mockImplementationOnce(() => new Promise<void>(resolve => { releaseCancel = resolve }))
            const switchPromise = rpcHandlers.get(RPC_METHODS.Switch)!() as Promise<unknown>
            await vi.waitFor(() => expect(releaseCancel).toBeTypeOf('function'))
            queue.push('late', { permissionMode: 'default', model: 'grok-b', effort: 'low' }, 'late')
            await new Promise<void>(resolve => setImmediate(resolve))
            await new Promise<void>(resolve => setImmediate(resolve))
            // Pre-fix the dequeue signal stayed live during the teardown: the
            // row was dequeued+ACKed and its model applied on the closing
            // backend. The teardown must abort the signal at entry instead.
            expect(consumed).not.toHaveBeenCalled()
            expect(harness.setModels.some(entry => entry.modelId === 'grok-b')).toBe(false)
            releaseCancel?.()
            await switchPromise
            expect(queue.pendingLocalIds()).toEqual([])
            queue.close()
            expect(await launchPromise).toBe('switch')
        } finally {
            releaseCancel?.()
            queue.close()
            await launchPromise.catch(() => {})
        }
    })

    it('forwards ACP native titles while retaining the prompt fallback', async () => {
        harness.nativeTitle = 'Native Grok title'
        const { session } = createSession()

        await grokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })

        expect(session.client.sendClaudeSessionMessage).toHaveBeenCalledWith({
            type: 'summary',
            summary: 'Native Grok title',
            leafUuid: expect.any(String)
        })
        expect(JSON.stringify(harness.prompts[1])).toContain('hapi_change_title')
    })

    it('rolls Auto back to Default when Grok does not advertise the feature', async () => {
        harness.autoCommandAvailable = false
        const { session } = createPermissionSession(['auto'])
        const rollbacks: string[] = []

        await grokRemoteLauncher(session as never, {
            model: 'grok-a',
            effort: 'low',
            onPermissionModeRollback: (mode) => rollbacks.push(mode)
        })

        expect(rollbacks).toEqual(['default'])
        expect(harness.prompts).toHaveLength(2)
        expect(JSON.stringify(harness.prompts[0])).toContain('/always-approve off')
        expect(session.sendSessionEvent).toHaveBeenCalledWith(expect.objectContaining({
            message: expect.stringContaining('not enabled')
        }))
    })
})

const sameMode: GrokMode = { permissionMode: 'default', model: 'grok-a', effort: 'low' }

function promptText(content: unknown): string {
    return JSON.stringify(content)
}

function interjectCalls(): Array<{ sessionId?: string; text?: string }> {
    return harness.extensionCalls
        .filter((call) => call.method === '_x.ai/interject')
        .map((call) => call.params as { sessionId?: string; text?: string })
        .filter((params) => params.sessionId !== 'hapi-interject-probe')
}

function advertisedSteer(session: { client: { updateAgentState: { mock: { calls: unknown[][] } } } }): boolean {
    return session.client.updateAgentState.mock.calls.some((call) => {
        const update = call[0]
        if (typeof update !== 'function') return false
        return update({}).steeringActive === true
    })
}

describe('grokRemoteLauncher steer', () => {
    afterEach(() => {
        harness.prompts = []
        harness.pendingApproval = false
        harness.extensionCalls = []
        harness.interject = null
        harness.promptInFlight = false
        harness.beforeSteerOpen = null
        harness.afterSteerClose = null
    })

    async function holdUserPrompt(text: string, mode: GrokMode = sameMode) {
        const { session, rpcHandlers } = createSession(true)
        const before = harness.backends.length
        const running = grokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })
        const prompt = Promise.withResolvers<void>()
        const backend = await vi.waitFor(() => {
            expect(harness.backends.length).toBeGreaterThan(before)
            return harness.backends.at(-1)!
        })
        backend.prompt.mockImplementation(async (_sessionId: string, content: unknown[], _onUpdate?: unknown, options?: { timing?: { onSent?: () => void; onAnswered?: () => void } }) => {
            harness.prompts.push(content)
            const body = promptText(content)
            if (body.includes('/always-approve') || body.includes('/auto')) return true
            if (!body.includes(text)) return true
            if (harness.beforeSteerOpen) await harness.beforeSteerOpen()
            harness.promptInFlight = true
            options?.timing?.onSent?.()
            try {
                await prompt.promise
            } finally {
                harness.promptInFlight = false
                options?.timing?.onAnswered?.()
            }
            if (harness.afterSteerClose) await harness.afterSteerClose()
            return true
        })
        session.queue.push(text, mode, 'turn-1')
        await vi.waitFor(() => expect(promptText(harness.prompts.at(-1))).toContain(text))
        return { session, rpcHandlers, running, prompt, backend }
    }

    it('folds a queued message into the in-flight prompt and does not send it again', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({ steered: true })
            expect(interjectCalls()).toEqual([{ sessionId: 'grok-new-session', text: 'PIVOT' }])
            await vi.waitFor(() => expect(advertisedSteer(session)).toBe(true))
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true })
            expect(session.queue.queue.map((item) => item.message)).not.toContain('PIVOT')
            expect(session.client.updateAgentState).toHaveBeenCalled()
            prompt.resolve()
            session.queue.close()
            await running
            expect(harness.prompts.map(promptText).some((body) => body.includes('PIVOT'))).toBe(false)
        } finally {
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('leaves a row queued when no prompt is in flight', async () => {
        const { session, rpcHandlers } = createSession(true)
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        vi.spyOn(session.queue, 'waitForDeferredBatch').mockImplementation(async function (this: MessageQueue2<GrokMode>, signal?: AbortSignal) {
            await gate
            return MessageQueue2.prototype.waitForDeferredBatch.call(this, signal)
        })
        const running = grokRemoteLauncher(session as never, { model: 'grok-a', effort: 'low' })
        try {
            await vi.waitFor(() => expect(rpcHandlers.has(RPC_METHODS.SteerQueuedMessage)).toBe(true))
            session.queue.push('later', sameMode, 'idle-1')
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'idle-1' }))
                .resolves.toEqual({ steered: false, error: 'No active steerable turn' })
            expect(interjectCalls()).toEqual([])
            expect(session.queue.queue.map((item) => item.localId)).toEqual(['idle-1'])
        } finally {
            release()
            session.queue.close()
            await running
        }
    })

    it('restores the row when interject is missing and sends it on the next turn', async () => {
        harness.interject = () => { throw new Error('Method not found: -32601') }
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({ steered: false, error: 'Failed to steer into the active turn' })
            expect(session.queue.queue.map((item) => item.localId)).toContain('steer-1')
            prompt.resolve()
            await vi.waitFor(() => expect(harness.prompts.map(promptText).some((body) => body.includes('PIVOT'))).toBe(true))
            session.queue.close()
            await running
        } finally {
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('keeps a different mode queued', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('other effort', { permissionMode: 'default', model: 'grok-a', effort: 'high' }, 'other-mode')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'other-mode' }))
                .resolves.toEqual({ steered: false, error: 'Queued message mode differs from the active turn' })
            expect(interjectCalls()).toEqual([])
            expect(session.queue.queue.map((item) => item.localId)).toEqual(['other-mode'])
        } finally {
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('does not steer during a slash turn', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('/status')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({ steered: false, error: 'No active steerable turn' })
            expect(interjectCalls()).toEqual([])
            expect(session.queue.queue.map((item) => item.localId)).toContain('steer-1')
        } finally {
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('refuses while an approval is waiting and leaves the row queued', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        harness.pendingApproval = true
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({
                    steered: false,
                    error: 'Grok is waiting for your approval; respond to it, then steer'
                })
            expect(interjectCalls()).toEqual([])
            expect(session.queue.queue.map((item) => item.localId)).toEqual(['steer-1'])
        } finally {
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('holds the row when the interject transport outcome is unknown', async () => {
        harness.interject = () => {
            const error = new Error('ACP request timed out')
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true })
            throw error
        }
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({ steered: false, error: 'Steer outcome is being reconciled' })
            expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1'])
            expect(session.queue.queue.map((item) => item.message)).not.toContain('PIVOT')
            prompt.resolve()
            session.queue.close()
            await running
            expect(harness.prompts.map(promptText).some((body) => body.includes('PIVOT'))).toBe(false)
        } finally {
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('does not steer before the prompt is on the wire', async () => {
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        harness.beforeSteerOpen = () => gate
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({ steered: false, error: 'No active steerable turn' })
            expect(interjectCalls()).toEqual([])
            expect(session.queue.queue.map((item) => item.localId)).toContain('steer-1')
        } finally {
            release()
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('does not steer after the prompt request has been answered', async () => {
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        harness.afterSteerClose = () => gate
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            prompt.resolve()
            await vi.waitFor(() => expect(harness.promptInFlight).toBe(false))
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({ steered: false, error: 'No active steerable turn' })
            expect(interjectCalls()).toEqual([])
            expect(session.queue.queue.map((item) => item.localId)).toContain('steer-1')
        } finally {
            release()
            session.queue.close()
            await running
        }
    })

    it('steers a follow-up that names the discovered model onto a turn queued without one', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes', {
            permissionMode: 'default',
            effort: 'low',
        })
        session.queue.push('PIVOT', sameMode, 'steer-1')
        try {
            await expect(rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
                .resolves.toEqual({ steered: true })
            expect(interjectCalls()).toEqual([{ sessionId: 'grok-new-session', text: 'PIVOT' }])
        } finally {
            prompt.resolve()
            session.queue.close()
            await running
        }
    })

    it('keeps a later row behind a steer whose acknowledgement is still pending', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        let releaseAck!: (value: boolean) => void
        const ack = new Promise<boolean>((resolve) => { releaseAck = resolve })
        vi.mocked(session.client.setSteerDeliveryState).mockImplementation(async (_ids?: string[], state?: 'queued' | 'dispatching') => {
            if (state === 'dispatching') return ack
            return true
        })
        session.queue.push('FIRST', sameMode, 'steer-1')
        session.queue.push('SECOND', sameMode, 'later')
        const steering = rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })
        try {
            await vi.waitFor(() => expect(releaseAck).toBeTypeOf('function'))
            prompt.resolve()
            await new Promise<void>((resolve) => setImmediate(resolve))
            expect(harness.prompts.map(promptText).some((body) => body.includes('SECOND'))).toBe(false)
            releaseAck(true)
            await expect(steering).resolves.toEqual({ steered: false, error: 'No active steerable turn' })
            await vi.waitFor(() => {
                expect(harness.prompts.map(promptText).some((body) => body.includes('FIRST') && body.includes('SECOND'))).toBe(true)
            })
            const combined = harness.prompts.map(promptText).find((body) => body.includes('FIRST') && body.includes('SECOND')) ?? ''
            expect(combined.indexOf('FIRST')).toBeLessThan(combined.indexOf('SECOND'))
        } finally {
            releaseAck?.(true)
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })

    it('returns an unsent steer to queued when local handoff resets the queue', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        let releaseAck!: (value: boolean) => void
        vi.mocked(session.client.setSteerDeliveryState).mockImplementation(async (_ids?: string[], state?: 'queued' | 'dispatching') => {
            if (state === 'dispatching') return await new Promise<boolean>((resolve) => { releaseAck = resolve })
            return true
        })
        session.queue.push('PIVOT', sameMode, 'steer-1')
        const steering = rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })
        try {
            await vi.waitFor(() => expect(releaseAck).toBeTypeOf('function'))
            session.queue.reset()
            releaseAck(true)
            await expect(steering).resolves.toEqual({ steered: false, error: 'Steer cancelled' })
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(session.client.setSteerDeliveryState).toHaveBeenCalledWith(['steer-1'], 'queued')
            expect(interjectCalls()).toEqual([])
        } finally {
            releaseAck?.(true)
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })

    it('does not let a missing interject reply block local handoff', async () => {
        const interject = Promise.withResolvers<unknown>()
        harness.interject = () => interject.promise
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        const steering = rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })
        try {
            await vi.waitFor(() => expect(interjectCalls()).toHaveLength(1))
            expect(harness.extensionCalls.at(-1)?.options).toEqual({ timeoutMs: 20_000 })
            prompt.resolve()
            await vi.waitFor(() => expect(session.thinking).toBe(false))
            await rpcHandlers.get(RPC_METHODS.Switch)!()
            await expect(running).resolves.toBe('switch')
            const error = new Error('ACP request timed out')
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true })
            interject.reject(error)
            await expect(steering).resolves.toEqual({ steered: false, error: 'Steer outcome is being reconciled' })
            expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1'])
            expect(harness.prompts.map(promptText).some((body) => body.includes('PIVOT'))).toBe(false)
        } finally {
            interject.reject(new Error('test cleanup'))
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })

    it('consumes a steer Grok accepted after local handoff reset the queue', async () => {
        const interject = Promise.withResolvers<{ status: string }>()
        harness.interject = () => interject.promise
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        session.queue.push('PIVOT', sameMode, 'steer-1')
        const steering = rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })
        try {
            await vi.waitFor(() => expect(interjectCalls()).toHaveLength(1))
            session.queue.reset()
            interject.resolve({ status: 'queued' })
            await expect(steering).resolves.toEqual({ steered: true })
            expect(session.client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true })
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
        } finally {
            interject.resolve({ status: 'queued' })
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })

    it('keeps an acknowledged queue restore queued when handoff lands during the ack', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        let releaseDispatch!: (value: boolean) => void
        let releaseQueued!: (value: boolean) => void
        vi.mocked(session.client.setSteerDeliveryState).mockImplementation(async (_ids?: string[], state?: 'queued' | 'dispatching') => {
            if (state === 'dispatching') return await new Promise<boolean>((resolve) => { releaseDispatch = resolve })
            if (state === 'queued') return await new Promise<boolean>((resolve) => { releaseQueued = resolve })
            return true
        })
        session.queue.push('PIVOT', sameMode, 'steer-1')
        const steering = rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })
        try {
            await vi.waitFor(() => expect(releaseDispatch).toBeTypeOf('function'))
            prompt.resolve()
            releaseDispatch(true)
            await vi.waitFor(() => expect(releaseQueued).toBeTypeOf('function'))
            session.queue.reset()
            releaseQueued(true)
            await expect(steering).resolves.toEqual({ steered: false, error: 'No active steerable turn' })
            expect(session.client.emitSteerIndeterminate).not.toHaveBeenCalled()
            expect(interjectCalls()).toEqual([])
            expect(session.client.setSteerDeliveryState).toHaveBeenCalledWith(['steer-1'], 'queued')
        } finally {
            releaseDispatch?.(true)
            releaseQueued?.(true)
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })

    it('does not announce ready while a steer reservation is still settling', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        let releaseAck!: (value: boolean) => void
        vi.mocked(session.client.setSteerDeliveryState).mockImplementation(async (_ids?: string[], state?: 'queued' | 'dispatching') => {
            if (state === 'dispatching') return await new Promise<boolean>((resolve) => { releaseAck = resolve })
            return true
        })
        session.queue.push('PIVOT', sameMode, 'steer-1')
        const steering = rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })
        const ready = () => session.sendSessionEvent.mock.calls.some((call) => (call[0] as { type?: string }).type === 'ready')
        try {
            await vi.waitFor(() => expect(releaseAck).toBeTypeOf('function'))
            prompt.resolve()
            await new Promise<void>((resolve) => setImmediate(resolve))
            expect(ready()).toBe(false)
            releaseAck(true)
            await expect(steering).resolves.toEqual({ steered: false, error: 'No active steerable turn' })
            await vi.waitFor(() => {
                expect(harness.prompts.map(promptText).some((body) => body.includes('PIVOT'))).toBe(true)
            })
        } finally {
            releaseAck?.(true)
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })

    it('reconciles a handoff when the queue restore is not acknowledged', async () => {
        const { session, rpcHandlers, running, prompt } = await holdUserPrompt('list primes')
        let releaseAck!: (value: boolean) => void
        vi.mocked(session.client.setSteerDeliveryState).mockImplementation(async (_ids?: string[], state?: 'queued' | 'dispatching') => {
            if (state === 'dispatching') return await new Promise<boolean>((resolve) => { releaseAck = resolve })
            return false
        })
        session.queue.push('PIVOT', sameMode, 'steer-1')
        const steering = rpcHandlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })
        try {
            await vi.waitFor(() => expect(releaseAck).toBeTypeOf('function'))
            session.queue.reset()
            releaseAck(true)
            await expect(steering).resolves.toEqual({ steered: false, error: 'Steer state is indeterminate' })
            expect(session.client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1'])
            expect(interjectCalls()).toEqual([])
        } finally {
            releaseAck?.(true)
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })

    it('does not advertise steer when the build has no interject method', async () => {
        harness.interject = () => { throw new Error('Method not found: -32601') }
        const { session, running, prompt } = await holdUserPrompt('list primes')
        try {
            await vi.waitFor(() => {
                expect(harness.extensionCalls.some((call) => (
                    call.method === '_x.ai/interject'
                    && (call.params as { sessionId?: string }).sessionId === 'hapi-interject-probe'
                ))).toBe(true)
            })
            await new Promise<void>((resolve) => setImmediate(resolve))
            expect(advertisedSteer(session)).toBe(false)
        } finally {
            prompt.resolve()
            session.queue.close()
            await running.catch(() => undefined)
        }
    })
})
