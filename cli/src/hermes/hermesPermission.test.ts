import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PermissionRequest } from '@/agent/types'
import { MessageQueue2 } from '@/utils/MessageQueue2'
import type { HermesMode } from './types'

type FakeHermesBackend = {
    permissionHandler: ((request: PermissionRequest) => void) | null
    respondToPermission: ReturnType<typeof vi.fn>
    setMode: ReturnType<typeof vi.fn>
    setModel: ReturnType<typeof vi.fn>
    prompt: ReturnType<typeof vi.fn>
    cancelPrompt: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
    initialize: ReturnType<typeof vi.fn>
    newSession: ReturnType<typeof vi.fn>
    loadSession: ReturnType<typeof vi.fn>
    getSessionModelsMetadata: ReturnType<typeof vi.fn>
    onSessionInfoUpdate: ReturnType<typeof vi.fn>
    onStderrError: ReturnType<typeof vi.fn>
    onPermissionRequest: ReturnType<typeof vi.fn>
}

const harness = vi.hoisted(() => ({
    backends: [] as FakeHermesBackend[],
    nextPromptScript: null as null | ((
        backend: FakeHermesBackend,
        onUpdate: (msg: unknown) => void
    ) => Promise<void>)
}))

vi.mock('./utils/hermesConfiguredModels', () => ({
    resolveHermesConfigModels: vi.fn(() => null),
    normalizeHermesCurrentModelId: vi.fn((currentModelId: string | null | undefined) => currentModelId ?? null)
}))

vi.mock('./utils/hermesBackend', () => ({
    createHermesBackend: vi.fn(() => {
        const backend: (typeof harness.backends)[number] = {
            permissionHandler: null,
            initialize: vi.fn(async () => {}),
            newSession: vi.fn(async () => 'hermes-session-1'),
            loadSession: vi.fn(async (config: { sessionId: string }) => config.sessionId),
            prompt: vi.fn(async (
                _sessionId: string,
                _content: unknown[],
                onUpdate: (message: unknown) => void,
                options?: { shouldSend?: () => boolean; timing?: { onSent?: () => void } }
            ) => {
                if (options?.shouldSend && !options.shouldSend()) return false
                options?.timing?.onSent?.()
                if (harness.nextPromptScript) {
                    const script = harness.nextPromptScript
                    harness.nextPromptScript = null
                    await script(backend, onUpdate)
                } else {
                    onUpdate({ type: 'text', text: 'ok' })
                }
                return true
            }),
            cancelPrompt: vi.fn(async () => {}),
            getSessionModelsMetadata: vi.fn(() => ({ availableModels: [], currentModelId: null })),
            setModel: vi.fn(async () => {}),
            setMode: vi.fn(async () => {}),
            onSessionInfoUpdate: vi.fn(),
            onStderrError: vi.fn(),
            onPermissionRequest: vi.fn((handler: (request: PermissionRequest) => void) => {
                backend.permissionHandler = handler
            }),
            respondToPermission: vi.fn(async () => {}),
            disconnect: vi.fn(async () => {})
        }
        harness.backends.push(backend)
        return backend
    })
}))

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: vi.fn(async () => ({
        server: { stop: vi.fn() },
        mcpServers: {}
    }))
}))

vi.mock('@/agent/acpSessionTitle', () => ({
    createAcpSessionTitleSync: vi.fn(() => ({ markManualTitle: vi.fn() })),
    registerAcpSessionTitleSync: vi.fn()
}))

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }))
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }))

import { HermesRemoteLauncher } from './hermesRemoteLauncher'

function makeSession(permissionMode: 'default' | 'read-only' | 'safe-yolo' | 'yolo') {
    const queue = new MessageQueue2<HermesMode>((m) => JSON.stringify(m))
    const handlers = new Map<string, (params?: unknown) => Promise<unknown>>()
    let sessionId: string | null = null
    let agentState: {
        requests?: Record<string, unknown>
        completedRequests?: Record<string, unknown>
    } = {}

    const session = {
        path: '/tmp/project',
        logPath: '/tmp/hermes.log',
        get sessionId() {
            return sessionId
        },
        getPermissionMode: () => permissionMode,
        queue,
        onSessionFound: vi.fn((id: string) => {
            sessionId = id
        }),
        onThinkingChange: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        client: {
            emitSessionReady: vi.fn(),
            getAgentStateSnapshot: () => agentState,
            updateAgentState: vi.fn((updater: (state: typeof agentState) => typeof agentState) => {
                agentState = updater(agentState)
            }),
            rpcHandlerManager: {
                registerHandler: vi.fn((name: string, fn: (params?: unknown) => Promise<unknown>) => {
                    handlers.set(name, fn)
                })
            }
        }
    }

    return { session, handlers, getAgentState: () => agentState }
}

function makeCommandRequest(id: string): PermissionRequest {
    return {
        id,
        sessionId: 'hermes-session-1',
        toolCallId: `call-${id}`,
        title: 'Run shell command: rm -rf /tmp/demo',
        kind: 'execute',
        rawInput: { command: 'rm -rf /tmp/demo' },
        options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
        ]
    }
}

describe('HermesRemoteLauncher real ACP permission handling', () => {
    afterEach(() => {
        harness.backends = []
        harness.nextPromptScript = null
    })

    it('keeps safe-yolo permission requests interactive on initial launch and after reconnect', async () => {
        const { session, handlers, getAgentState } = makeSession('safe-yolo')
        const running = new HermesRemoteLauncher(session as never).launch()

        let releaseFirstPrompt!: () => void
        try {
            await vi.waitFor(() => expect(handlers.has('permission')).toBe(true))
            const firstBackend = harness.backends[0]!

            harness.nextPromptScript = async (backend, onUpdate) => {
                backend.permissionHandler!(makeCommandRequest('perm-safe-1'))
                await new Promise<void>((resolve) => {
                    releaseFirstPrompt = resolve
                })
                onUpdate({ type: 'text', text: 'done 1' })
            }
            session.queue.push('run command in safe-yolo', { permissionMode: 'safe-yolo' })

            await vi.waitFor(() => expect(getAgentState().requests?.['perm-safe-1']).toBeDefined())
            expect(firstBackend.setMode).toHaveBeenCalledWith('hermes-session-1', 'accept_edits')
            expect(firstBackend.respondToPermission).not.toHaveBeenCalled()

            await handlers.get('permission')!({ id: 'perm-safe-1', approved: true })
            await vi.waitFor(() => expect(firstBackend.respondToPermission).toHaveBeenCalledWith(
                'hermes-session-1',
                expect.objectContaining({ id: 'perm-safe-1' }),
                { outcome: 'selected', optionId: 'allow_once' }
            ))
            releaseFirstPrompt()

            // Force reconnect on closed transport during prompt dispatch and verify safe-yolo stays interactive.
            let releaseSecondPrompt!: () => void
            try {
                firstBackend.prompt.mockRejectedValueOnce(new Error('ACP transport is closed'))
                harness.nextPromptScript = async (backend, onUpdate) => {
                    backend.permissionHandler!(makeCommandRequest('perm-safe-2'))
                    await new Promise<void>((resolve) => {
                        releaseSecondPrompt = resolve
                    })
                    onUpdate({ type: 'text', text: 'done 2' })
                }
                session.queue.push('second turn after reconnect', { permissionMode: 'safe-yolo' })

                await vi.waitFor(() => expect(harness.backends).toHaveLength(2))
                const secondBackend = harness.backends[1]!
                await vi.waitFor(() => expect(getAgentState().requests?.['perm-safe-2']).toBeDefined())
                expect(secondBackend.respondToPermission).not.toHaveBeenCalled()

                await handlers.get('permission')!({ id: 'perm-safe-2', approved: true })
                await vi.waitFor(() => expect(secondBackend.respondToPermission).toHaveBeenCalledWith(
                    'hermes-session-1',
                    expect.objectContaining({ id: 'perm-safe-2' }),
                    { outcome: 'selected', optionId: 'allow_once' }
                ))
            } finally {
                releaseSecondPrompt?.()
            }
        } finally {
            releaseFirstPrompt?.()
            session.queue.close()
            await running
        }
    })

    it('auto-approves command permission requests once in yolo mode without leaving session grants after downgrade', async () => {
        const { AcpSdkBackend } = await import('@/agent/backends/acp/AcpSdkBackend')
        const { AcpStdioTransport } = await import('@/agent/backends/acp/AcpStdioTransport')
        const { createHermesBackend } = await import('./utils/hermesBackend')

        let currentMode: 'default' | 'read-only' | 'safe-yolo' | 'yolo' = 'yolo'
        const { session, handlers, getAgentState } = makeSession('yolo')
        session.getPermissionMode = () => currentMode

        // Drive a real AcpSdkBackend + real AcpPermissionHandler against an ACP
        // server simulating Hermes's `acp_adapter/permissions.py` session-grant table.
        const sessionGrants = new Set<string>()
        const permissionOutcomes: Array<unknown> = []
        const requestHandlers = new Map<string, (params: unknown, requestId: string | number | null) => Promise<unknown>>()
        let promptCallCount = 0

        const fakeTransport = {
            onNotification: vi.fn(),
            onStderrError: vi.fn(),
            registerRequestHandler: vi.fn((method: string, fn: (params: unknown, requestId: string | number | null) => Promise<unknown>) => {
                requestHandlers.set(method, fn)
            }),
            isAlive: () => true,
            close: vi.fn(async () => {}),
            sendRequest: vi.fn(async (method: string, params?: Record<string, unknown>) => {
                if (method === 'initialize') {
                    return { protocolVersion: 1, agentCapabilities: { loadSession: true } }
                }
                if (method === 'session/new') {
                    return {
                        sessionId: 'hermes-real-acp-1',
                        modes: { currentModeId: 'default', availableModes: [] },
                        models: { currentModelId: 'openrouter:openai/gpt-5', availableModels: [] }
                    }
                }
                if (method === 'session/set_mode') {
                    return {}
                }
                if (method === 'session/prompt') {
                    promptCallCount += 1
                    const commandPattern = 'rm -rf /tmp/demo'
                    if (!sessionGrants.has(commandPattern)) {
                        const permHandler = requestHandlers.get('session/request_permission')
                        expect(permHandler).toBeTypeOf('function')
                        const response = await permHandler!(
                            {
                                sessionId: 'hermes-real-acp-1',
                                toolCall: {
                                    toolCallId: `perm-check-${promptCallCount}`,
                                    title: `Dangerous command: ${commandPattern}`,
                                    kind: 'execute',
                                    rawInput: { command: commandPattern }
                                },
                                options: [
                                    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
                                    { optionId: 'allow_session', kind: 'allow_always', name: 'Allow for session' },
                                    { optionId: 'allow_always', kind: 'allow_always', name: 'Allow always' },
                                    { optionId: 'deny', kind: 'reject_once', name: 'Deny' }
                                ]
                            },
                            `req-perm-${promptCallCount}`
                        ) as { outcome?: { outcome?: string; optionId?: string } }
                        permissionOutcomes.push(response)
                        const chosen = response?.outcome?.outcome === 'selected' ? response.outcome.optionId : undefined
                        if (chosen === 'allow_session' || chosen === 'allow_always') {
                            sessionGrants.add(commandPattern)
                        }
                    }
                    return { stopReason: 'end_turn' }
                }
                throw new Error(`Unexpected ACP request: ${method} (${JSON.stringify(params)})`)
            })
        }

        const transportSpy = vi.spyOn(AcpStdioTransport, 'create').mockResolvedValueOnce(fakeTransport as never)
        const createSpy = vi.mocked(createHermesBackend)
        const baseImpl = createSpy.getMockImplementation()!
        createSpy.mockImplementationOnce(() => new AcpSdkBackend({ command: 'hermes', args: ['acp'] }) as never)

        const running = new HermesRemoteLauncher(session as never).launch()

        try {
            await vi.waitFor(() => expect(handlers.has('permission')).toBe(true))
            session.queue.push('turn 1 in yolo', { permissionMode: 'yolo' })

            await vi.waitFor(() => expect(permissionOutcomes).toHaveLength(1))
            expect(permissionOutcomes[0]).toEqual({
                outcome: { outcome: 'selected', optionId: 'allow_once' }
            })
            expect(sessionGrants.size).toBe(0)
            expect(getAgentState().requests ?? {}).toEqual({})

            // Downgrade from yolo to read-only: the same command must still require user approval.
            currentMode = 'read-only'
            session.queue.push('turn 2 downgraded to read-only', { permissionMode: 'read-only' })

            await vi.waitFor(() => {
                const pendingIds = Object.keys(getAgentState().requests ?? {})
                expect(pendingIds).toHaveLength(1)
            })
            const pendingReadOnlyId = Object.keys(getAgentState().requests ?? {})[0]!
            expect(permissionOutcomes).toHaveLength(1)

            await handlers.get('permission')!({ id: pendingReadOnlyId, approved: false })
            await vi.waitFor(() => expect(permissionOutcomes).toHaveLength(2))
            expect(permissionOutcomes[1]).toEqual({
                outcome: { outcome: 'selected', optionId: 'deny' }
            })

            // Downgrade to default also remains interactive because no session grant was stored.
            currentMode = 'default'
            session.queue.push('turn 3 in default', { permissionMode: 'default' })

            await vi.waitFor(() => {
                const pendingIds = Object.keys(getAgentState().requests ?? {})
                expect(pendingIds).toHaveLength(1)
            })
            const pendingDefaultId = Object.keys(getAgentState().requests ?? {})[0]!
            await handlers.get('permission')!({ id: pendingDefaultId, approved: true })
            await vi.waitFor(() => expect(permissionOutcomes).toHaveLength(3))
            expect(permissionOutcomes[2]).toEqual({
                outcome: { outcome: 'selected', optionId: 'allow_once' }
            })
        } finally {
            transportSpy.mockRestore()
            createSpy.mockImplementation(baseImpl)
            session.queue.close()
            await running
        }
    })

    it('keeps execute and untyped command requests interactive in read-only mode while auto-approving known read-only requests', async () => {
        const { session, handlers, getAgentState } = makeSession('read-only')
        const running = new HermesRemoteLauncher(session as never).launch()

        let releaseFirstPrompt!: () => void
        try {
            await vi.waitFor(() => expect(handlers.has('permission')).toBe(true))
            const firstBackend = harness.backends[0]!

            harness.nextPromptScript = async (backend, onUpdate) => {
                // Known read-only request auto-approves once.
                backend.permissionHandler!({
                    id: 'perm-ro-read',
                    sessionId: 'hermes-session-1',
                    toolCallId: 'call-ro-read',
                    title: 'Read file',
                    kind: 'read',
                    rawInput: { path: 'README.md' },
                    options: [
                        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
                    ]
                })
                // Command request (kind: 'execute') must stay interactive.
                backend.permissionHandler!(makeCommandRequest('perm-ro-exec'))
                // Untyped command request without kind must also stay interactive.
                backend.permissionHandler!({
                    id: 'perm-ro-untyped',
                    sessionId: 'hermes-session-1',
                    toolCallId: 'call-ro-untyped',
                    title: 'Run shell command',
                    rawInput: { command: 'touch pwned' },
                    options: [
                        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
                    ]
                })
                await new Promise<void>((resolve) => {
                    releaseFirstPrompt = resolve
                })
                onUpdate({ type: 'text', text: 'done ro 1' })
            }
            session.queue.push('run in read-only', { permissionMode: 'read-only' })

            await vi.waitFor(() => expect(firstBackend.respondToPermission).toHaveBeenCalledWith(
                'hermes-session-1',
                expect.objectContaining({ id: 'perm-ro-read' }),
                { outcome: 'selected', optionId: 'allow_once' }
            ))
            await vi.waitFor(() => {
                expect(getAgentState().requests?.['perm-ro-exec']).toBeDefined()
                expect(getAgentState().requests?.['perm-ro-untyped']).toBeDefined()
            })
            expect(firstBackend.respondToPermission).toHaveBeenCalledTimes(1)

            await handlers.get('permission')!({ id: 'perm-ro-exec', approved: false })
            await handlers.get('permission')!({ id: 'perm-ro-untyped', approved: true })
            await vi.waitFor(() => expect(firstBackend.respondToPermission).toHaveBeenCalledWith(
                'hermes-session-1',
                expect.objectContaining({ id: 'perm-ro-exec' }),
                { outcome: 'selected', optionId: 'reject_once' }
            ))
            await vi.waitFor(() => expect(firstBackend.respondToPermission).toHaveBeenCalledWith(
                'hermes-session-1',
                expect.objectContaining({ id: 'perm-ro-untyped' }),
                { outcome: 'selected', optionId: 'allow_once' }
            ))
            releaseFirstPrompt()

            // Reconnect must also keep read-only execution requests interactive.
            let releaseSecondPrompt!: () => void
            try {
                firstBackend.prompt.mockRejectedValueOnce(new Error('ACP transport is closed'))
                harness.nextPromptScript = async (backend, onUpdate) => {
                    backend.permissionHandler!(makeCommandRequest('perm-ro-reconnect'))
                    await new Promise<void>((resolve) => {
                        releaseSecondPrompt = resolve
                    })
                    onUpdate({ type: 'text', text: 'done ro 2' })
                }
                session.queue.push('second turn in read-only', { permissionMode: 'read-only' })

                await vi.waitFor(() => expect(harness.backends).toHaveLength(2))
                const secondBackend = harness.backends[1]!
                await vi.waitFor(() => expect(getAgentState().requests?.['perm-ro-reconnect']).toBeDefined())
                expect(secondBackend.respondToPermission).not.toHaveBeenCalled()

                await handlers.get('permission')!({ id: 'perm-ro-reconnect', approved: true })
                await vi.waitFor(() => expect(secondBackend.respondToPermission).toHaveBeenCalledWith(
                    'hermes-session-1',
                    expect.objectContaining({ id: 'perm-ro-reconnect' }),
                    { outcome: 'selected', optionId: 'allow_once' }
                ))
            } finally {
                releaseSecondPrompt?.()
            }
        } finally {
            releaseFirstPrompt?.()
            session.queue.close()
            await running
        }
    })

    it('surfaces model confirmation permission requests issued during startup and reconnect setModel', async () => {
        const { session, handlers, getAgentState } = makeSession('default')
        let startupPhase = true
        let nextBackend = harness.backends[0]
        const confirmPermissionDuringSetModel = async (backend: FakeHermesBackend, permId: string) => {
            await new Promise<void>((resolve, reject) => {
                if (!backend.permissionHandler) {
                    reject(new Error('permission handler was not registered before setModel'))
                    return
                }
                backend.respondToPermission.mockImplementationOnce(async (_sid, req, response) => {
                    expect(req.id).toBe(permId)
                    expect(response).toEqual({ outcome: 'selected', optionId: 'allow_once' })
                    resolve()
                })
                backend.permissionHandler({
                    id: permId,
                    sessionId: 'hermes-session-1',
                    toolCallId: `call-${permId}`,
                    title: 'Switch model',
                    kind: 'other',
                    rawInput: { model: 'custom:magpie:qwen-plus' },
                    options: [
                        { optionId: 'allow_once', name: 'Switch anyway', kind: 'allow_once' },
                        { optionId: 'deny', name: 'Cancel', kind: 'reject_once' }
                    ]
                })
            })
        }

        const { createHermesBackend } = await import('./utils/hermesBackend')
        const createSpy = vi.mocked(createHermesBackend)
        const baseImpl = createSpy.getMockImplementation()!
        createSpy.mockImplementation(() => {
            const created = baseImpl() as unknown as FakeHermesBackend
            nextBackend = created
            created.getSessionModelsMetadata.mockImplementation(() => ({
                availableModels: [
                    { modelId: 'custom:magpie:initial', name: 'initial' },
                    { modelId: 'custom:magpie:qwen-plus', name: 'qwen-plus' }
                ],
                currentModelId: 'custom:magpie:initial'
            }))
            if (startupPhase) {
                startupPhase = false
                created.setModel.mockImplementationOnce(async () => {
                    await confirmPermissionDuringSetModel(created, 'perm-startup-model')
                })
            } else {
                created.setModel.mockImplementationOnce(async () => {
                    await confirmPermissionDuringSetModel(created, 'perm-reconnect-model')
                })
            }
            return created as unknown as ReturnType<typeof createHermesBackend>
        })

        const running = new HermesRemoteLauncher(session as never, {
            model: 'custom:magpie:qwen-plus'
        }).launch()

        try {
            await vi.waitFor(() => expect(getAgentState().requests?.['perm-startup-model']).toBeDefined())
            // Native readiness is emitted before blocking on startup model confirmation so
            // list-based reopen completes and clients can open the chat to answer the prompt,
            // while prompt dispatch remains gated until confirmation resolves.
            expect(session.client.emitSessionReady).toHaveBeenCalledOnce()
            session.queue.push('gated until startup confirmation resolves', {
                permissionMode: 'default',
                model: 'custom:magpie:qwen-plus'
            })
            await new Promise((resolve) => setTimeout(resolve, 40))
            expect(nextBackend!.prompt).not.toHaveBeenCalled()

            await handlers.get('permission')!({ id: 'perm-startup-model', approved: true })
            await vi.waitFor(() => expect(nextBackend!.prompt).toHaveBeenCalledTimes(1))

            // Trigger transport close -> reconnect, which restores custom:magpie:qwen-plus via setModel.
            nextBackend!.prompt.mockRejectedValueOnce(new Error('ACP transport is closed'))
            session.queue.push('after reconnect', { permissionMode: 'default', model: 'custom:magpie:qwen-plus' })

            await vi.waitFor(() => expect(getAgentState().requests?.['perm-reconnect-model']).toBeDefined())
            await handlers.get('permission')!({ id: 'perm-reconnect-model', approved: true })
            await vi.waitFor(() => expect(harness.backends).toHaveLength(2))
            await vi.waitFor(() => expect(harness.backends[1]!.prompt).toHaveBeenCalledTimes(1))
        } finally {
            createSpy.mockImplementation(baseImpl)
            session.queue.close()
            await running
        }
    })

    it('reports native readiness during session-list reopen before model confirmation settles while gating prompt dispatch', async () => {
        const { session, handlers, getAgentState } = makeSession('default')
        session.onSessionFound('hermes-existing-native-id')
        session.onSessionFound.mockClear()

        const { createHermesBackend } = await import('./utils/hermesBackend')
        const createSpy = vi.mocked(createHermesBackend)
        const baseImpl = createSpy.getMockImplementation()!
        let resumedBackend!: FakeHermesBackend
        createSpy.mockImplementation(() => {
            const created = baseImpl() as unknown as FakeHermesBackend
            resumedBackend = created
            created.loadSession.mockImplementation(async (config: { sessionId: string; validateResponse?: (res: unknown) => void }) => {
                config.validateResponse?.({
                    sessionId: config.sessionId,
                    models: {
                        currentModelId: 'custom:magpie:initial',
                        availableModels: [
                            { modelId: 'custom:magpie:initial', name: 'initial' },
                            { modelId: 'custom:magpie:saved-guarded', name: 'saved-guarded' }
                        ]
                    }
                })
                return config.sessionId
            })
            created.getSessionModelsMetadata.mockImplementation(() => ({
                availableModels: [
                    { modelId: 'custom:magpie:initial', name: 'initial' },
                    { modelId: 'custom:magpie:saved-guarded', name: 'saved-guarded' }
                ],
                currentModelId: 'custom:magpie:initial'
            }))
            created.setModel.mockImplementationOnce(async () => {
                await new Promise<void>((resolve, reject) => {
                    created.respondToPermission.mockImplementationOnce(async (_sid, _req, response) => {
                        if (response.outcome === 'selected' && response.optionId === 'allow_once') {
                            resolve()
                        } else {
                            reject(new Error('model_switch_cancelled'))
                        }
                    })
                    created.permissionHandler!({
                        id: 'perm-reopen-confirm',
                        sessionId: 'hermes-existing-native-id',
                        toolCallId: 'call-reopen-confirm',
                        title: 'Restore saved model?',
                        kind: 'other',
                        rawInput: { model: 'custom:magpie:saved-guarded' },
                        options: [
                            { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
                            { optionId: 'deny', name: 'Cancel', kind: 'reject_once' }
                        ]
                    })
                })
            })
            return created as unknown as ReturnType<typeof createHermesBackend>
        })

        const running = new HermesRemoteLauncher(session as never, {
            model: 'custom:magpie:saved-guarded'
        }).launch()

        try {
            // Reopen caller receives session-ready immediately after validated session/load
            // even while restoring the saved model awaits interactive confirmation.
            await vi.waitFor(() => expect(session.client.emitSessionReady).toHaveBeenCalledOnce())
            await vi.waitFor(() => expect(getAgentState().requests?.['perm-reopen-confirm']).toBeDefined())

            session.queue.push('prompt sent after reopen', {
                permissionMode: 'default',
                model: 'custom:magpie:saved-guarded'
            })
            await new Promise((resolve) => setTimeout(resolve, 40))
            expect(resumedBackend.prompt).not.toHaveBeenCalled()

            await handlers.get('permission')!({ id: 'perm-reopen-confirm', approved: true })
            await vi.waitFor(() => expect(resumedBackend.prompt).toHaveBeenCalledTimes(1))
        } finally {
            createSpy.mockImplementation(baseImpl)
            session.queue.close()
            await running
        }
    })

    it('honors a declined model-switch confirmation without re-prompting on a timer until a new model is chosen', async () => {
        const { session, handlers, getAgentState } = makeSession('default')
        let desiredPref = { model: 'custom:magpie:guarded' as string | null, revision: 1 }
        const launcher = new HermesRemoteLauncher(session as never, {
            initialModelRevision: 0,
            modelRetryDelayMs: 25,
            getModelPreference: () => desiredPref
        })
        const running = launcher.launch()

        try {
            await vi.waitFor(() => expect(handlers.has('permission')).toBe(true))
            const backend = harness.backends[0]!
            let setModelAttempts = 0
            backend.setModel.mockImplementation(async (_sid: string, model: string) => {
                if (model === 'custom:magpie:guarded') {
                    setModelAttempts += 1
                    await new Promise<void>((resolve, reject) => {
                        backend.respondToPermission.mockImplementationOnce(async (_s, _r, response) => {
                            if (response.outcome === 'selected' && response.optionId === 'deny') {
                                reject(new Error('model_switch_cancelled: user declined confirmation'))
                                return
                            }
                            resolve()
                        })
                        backend.permissionHandler!({
                            id: `perm-decline-${setModelAttempts}`,
                            sessionId: 'hermes-session-1',
                            toolCallId: `call-decline-${setModelAttempts}`,
                            title: 'Switch to guarded model?',
                            kind: 'other',
                            rawInput: { model },
                            options: [
                                { optionId: 'allow_once', name: 'Switch anyway', kind: 'allow_once' },
                                { optionId: 'deny', name: 'Cancel', kind: 'reject_once' }
                            ]
                        })
                    })
                }
            })

            session.queue.push('prompt with declined confirmation', {
                permissionMode: 'default',
                model: 'custom:magpie:guarded',
                modelRevision: 1
            }, 'p-decline-real')

            await vi.waitFor(() => expect(getAgentState().requests?.['perm-decline-1']).toBeDefined())
            await handlers.get('permission')!({ id: 'perm-decline-1', approved: false })

            await vi.waitFor(() => expect(session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: expect.stringContaining('was cancelled')
            }))
            await new Promise((resolve) => setTimeout(resolve, 120))
            expect(setModelAttempts).toBe(1)
            expect(backend.prompt).not.toHaveBeenCalled()

            desiredPref = { model: 'custom:magpie:usable', revision: 2 }
            launcher.notifyModelPreferenceChanged()
            await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledTimes(1))
            expect(setModelAttempts).toBe(1)
        } finally {
            session.queue.close()
            await running
        }
    })
})
