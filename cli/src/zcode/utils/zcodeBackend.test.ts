import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { AgentMessage } from '@/agent/types'

const fakeTransport = {
    start: vi.fn(),
    respond: vi.fn(),
    kill: vi.fn(),
    rejectAll: vi.fn(),
    onServerRequest: vi.fn(),
    onEvent: vi.fn(),
    onClose: vi.fn(),
    onError: vi.fn(),
    request: vi.fn(),
}

vi.mock('../zcodeTransport', () => ({
    ZCodeTransport: class {
        constructor(_options: unknown) { return fakeTransport }
    },
    ZCodeRpcError: class ZCodeRpcError extends Error {
        rpcCode: number | undefined
        data: unknown
        constructor(message: string, rpcCode?: number, data?: unknown) {
            super(message)
            this.name = 'ZCodeRpcError'
            this.rpcCode = rpcCode
            this.data = data
        }
    },
}))
vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() },
}))

const { ZCodeSdkBackend } = await import('./zcodeBackend')
const { ZCodeRpcError } = await import('../zcodeTransport')

function makeBackend(): InstanceType<typeof ZCodeSdkBackend> {
    return new ZCodeSdkBackend({ command: 'node', args: ['zcode.cjs'], spawnCwd: '/work' })
}

function eventHandler(): (msg: unknown) => void {
    return fakeTransport.onEvent.mock.calls[0][0] as (msg: unknown) => void
}

function requestedMethods(): string[] {
    return fakeTransport.request.mock.calls.map((call) => call[0] as string)
}

describe('ZCodeSdkBackend.prompt — idle resume retry', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('resumes and retries when session/send hits runtimeNotReady', async () => {
        const backend = makeBackend()
        await backend.initialize()

        let sendCount = 0
        fakeTransport.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [], sessionId: params.sessionId }
            if (method === 'session/send') {
                sendCount++
                if (sendCount === 1) {
                    throw new ZCodeRpcError('Session runtime is not ready', -32004, { code: 'runtimeNotReady' })
                }
                return { accepted: true, sessionId: params.sessionId }
            }
            if (method === 'session/resume') return { session: { sessionId: params.sessionId } }
            return {}
        })

        const promptPromise = backend.prompt('sess_x', [{ type: 'text', text: 'hi' }], vi.fn())
        // The turn-completed operation event resolves prompt()'s done gate.
        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        await promptPromise

        const methods = requestedMethods()
        expect(methods.filter((m) => m === 'session/send')).toHaveLength(2)
        expect(methods).toContain('session/resume')
        // resume sits between the failed first send and the successful retry
        const resumeIdx = methods.indexOf('session/resume')
        const sendIdxs = methods.reduce<number[]>((acc, m, i) => (m === 'session/send' ? [...acc, i] : acc), [])
        expect(resumeIdx).toBeGreaterThan(sendIdxs[0])
        expect(resumeIdx).toBeLessThan(sendIdxs[1])
    })

    it('recreates the session when resume reports session-not-found (cold eviction)', async () => {
        const backend = makeBackend()
        await backend.initialize()

        let sendCount = 0
        fakeTransport.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [], sessionId: params.sessionId }
            if (method === 'session/create') return { session: { sessionId: 'sess_new' } }
            if (method === 'session/resume') {
                // A cold session was evicted AND deleted — resume cannot find it.
                throw new ZCodeRpcError('Session not found: sess_old', -32004, { code: 'sessionNotFound' })
            }
            if (method === 'session/send') {
                sendCount++
                if (sendCount === 1) {
                    throw new ZCodeRpcError('Session runtime is not ready', -32004, { code: 'runtimeNotReady' })
                }
                return { accepted: true, sessionId: params.sessionId }
            }
            return {}
        })

        const recreated: string[] = []
        backend.onSessionRecreated((id) => recreated.push(id))

        const promptPromise = backend.prompt('sess_old', [{ type: 'text', text: 'hi' }], vi.fn())
        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        await promptPromise

        const methods = requestedMethods()
        expect(methods).toContain('session/resume')
        expect(methods).toContain('session/create')
        expect(recreated).toEqual(['sess_new'])
        expect(backend.getCurrentSessionId()).toBe('sess_new')
        // The retry send carried the NEW session id.
        const sendCalls = fakeTransport.request.mock.calls.filter((c) => c[0] === 'session/send')
        expect(sendCalls).toHaveLength(2)
        expect((sendCalls[1][1] as Record<string, unknown>).sessionId).toBe('sess_new')
    })

    it('rethrows a resume error that is not session-not-found', async () => {
        const backend = makeBackend()
        await backend.initialize()

        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [] }
            if (method === 'session/send') throw new ZCodeRpcError('Session runtime is not ready', -32004, { code: 'runtimeNotReady' })
            if (method === 'session/resume') throw new ZCodeRpcError('Resume blew up', -32603)
            return {}
        })

        const promptPromise = backend.prompt('sess_x', [{ type: 'text', text: 'hi' }], vi.fn())
        await expect(promptPromise).rejects.toThrow('Resume blew up')
        expect(requestedMethods()).not.toContain('session/create')
    })

    it('rethrows a non-runtimeNotReady error without resuming', async () => {
        const backend = makeBackend()
        await backend.initialize()

        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [] }
            if (method === 'session/send') throw new ZCodeRpcError('Internal failure', -32603)
            return {}
        })

        const promptPromise = backend.prompt('sess_x', [{ type: 'text', text: 'hi' }], vi.fn())
        await expect(promptPromise).rejects.toThrow('Internal failure')
        expect(requestedMethods()).not.toContain('session/resume')
    })

    it('detects runtimeNotReady by data.code alone (no rpc code)', async () => {
        const backend = makeBackend()
        await backend.initialize()

        let sendCount = 0
        fakeTransport.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [], sessionId: params.sessionId }
            if (method === 'session/send') {
                sendCount++
                if (sendCount === 1) {
                    // data.code only — rpcCode undefined
                    throw new ZCodeRpcError('Session runtime is not ready', undefined, { code: 'runtimeNotReady' })
                }
                return { accepted: true, sessionId: params.sessionId }
            }
            if (method === 'session/resume') return { session: { sessionId: params.sessionId } }
            return {}
        })

        const promptPromise = backend.prompt('sess_x', [{ type: 'text', text: 'hi' }], vi.fn())
        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        await promptPromise
        expect(requestedMethods()).toContain('session/resume')
    })
})

describe('ZCodeSdkBackend — server request dispatch', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    function serverRequestHandler(): (method: string, params: Record<string, unknown>, id: string) => void {
        return fakeTransport.onServerRequest.mock.calls[0][0]
    }

    it('answers session/requestRuntimePreferences', async () => {
        const backend = makeBackend()
        await backend.initialize()
        serverRequestHandler()('session/requestRuntimePreferences', { sessionId: 's', scope: 'runtime-materialization' }, 'server-1')
        expect(fakeTransport.respond).toHaveBeenCalledWith('server-1', { nativeSearchEnhancementsEnabled: true })
    })

    it('answers session/readReplyLanguage', async () => {
        const backend = makeBackend()
        await backend.initialize()
        serverRequestHandler()('session/readReplyLanguage', { sessionId: 's' }, 'server-2')
        expect(fakeTransport.respond).toHaveBeenCalledWith('server-2', { language: 'en-US' })
    })

    it('forwards interaction/requestPermission to the handler and stores context', async () => {
        const backend = makeBackend()
        await backend.initialize()
        const seen: unknown[] = []
        backend.onPermissionRequest((req) => seen.push(req))

        serverRequestHandler()('interaction/requestPermission', {
            requestId: 'perm_1',
            sessionId: 'sess_x',
            toolCallId: 'call_1',
            toolName: 'Write',
            input: { file_path: '/x' },
            riskLevel: 'medium',
            options: [
                { kind: 'allow_once', name: 'Allow once', optionId: 'allow_once', response: { decision: 'allow', reason: 'Approved once' } },
                { kind: 'deny', name: 'Deny', optionId: 'deny', response: { decision: 'deny' } },
            ],
        }, 'server-3')

        expect(seen).toHaveLength(1)
        const request = seen[0] as { id: string; options: Array<{ optionId: string; kind: string }> }
        expect(request.id).toBe('perm_1')
        expect(request.options.map((o) => o.kind)).toEqual(['allow_once', 'reject_once'])

        // Approving echoes the allow_once option's embedded response.
        await backend.respondToPermission('sess_x', request as never, { outcome: 'selected', optionId: 'allow_once' })
        expect(fakeTransport.respond).toHaveBeenCalledWith('server-3', { decision: 'allow', reason: 'Approved once' })
    })

    it('acks unknown server requests with an empty result', async () => {
        const backend = makeBackend()
        await backend.initialize()
        serverRequestHandler()('subagents/readRuntimeConfig', { sessionId: 's' }, 'server-4')
        expect(fakeTransport.respond).toHaveBeenCalledWith('server-4', {})
    })
})

describe('ZCodeSdkBackend — event handling', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('converts session/event payloads and forwards to onUpdate', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ eventSeq: 0, events: [], sessionId: 'sess_x', accepted: true })
        const messages: AgentMessage[] = []
        const promptPromise = backend.prompt('sess_x', [{ type: 'text', text: 'hi' }], (m) => messages.push(m))

        eventHandler()({ method: 'session/event', params: { payload: { kind: 'text_delta', delta: 'pong', done: false } } })
        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        await promptPromise

        expect(messages).toContainEqual({ type: 'text', text: 'pong', live: true })
    })

    it('caches models from state.updated', async () => {
        const backend = makeBackend()
        await backend.initialize()
        eventHandler()({
            method: 'state.updated',
            params: {
                patch: {
                    model: {
                        available: [{ ref: { providerId: 'qwen-local', modelId: 'qwen4-v100' }, label: 'qwen4-v100', contextWindow: 200000 }],
                        current: 'qwen4-v100',
                    },
                },
            },
        })
        const meta = backend.getSessionModelsMetadata('sess_x')
        expect(meta?.availableModels).toEqual([{ modelId: 'qwen4-v100', name: 'qwen4-v100' }])
        expect(meta?.currentModelId).toBe('qwen4-v100')
    })
})
describe('ZCodeSdkBackend — MCP bridge injection (P6/P3)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('forwards mcpServers to session/create', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ session: { sessionId: 'sess_mcp' } })
        const mcpServers = [{ name: 'hapi', command: 'node', args: ['bridge.cjs'], env: [] }]

        const id = await backend.newSession({ cwd: '/work', mcpServers })

        expect(id).toBe('sess_mcp')
        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/create')
        expect(call?.[1]).toMatchObject({
            workspace: { workspacePath: '/work', workspaceKey: '/work' },
            mcpServers,
        })
    })

    it('omits mcpServers from session/create when the list is empty', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ session: { sessionId: 'sess_mcp' } })

        await backend.newSession({ cwd: '/work', mcpServers: [] })

        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/create')
        expect(call?.[1]).not.toHaveProperty('mcpServers')
    })

    it('forwards mcpServers to session/resume on loadSession', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ session: { sessionId: 'sess_r' } })
        const mcpServers = [{ name: 'hapi', command: 'node', args: [], env: [] }]

        await backend.loadSession({ cwd: '/work', sessionId: 'sess_r', mcpServers })

        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/resume')
        expect(call?.[1]).toMatchObject({ sessionId: 'sess_r', mcpServers })
    })

    it('recreates a cold-evicted session carrying the remembered mcpServers', async () => {
        const backend = makeBackend()
        await backend.initialize()
        const mcpServers = [{ name: 'hapi', command: 'node', args: [], env: [] }]
        let sendCount = 0
        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [], sessionId: 'sess_old' }
            if (method === 'session/send') {
                sendCount++
                if (sendCount === 1) {
                    throw new ZCodeRpcError('Session runtime is not ready', -32004, { code: 'runtimeNotReady' })
                }
                return { accepted: true, sessionId: 'sess_new' }
            }
            if (method === 'session/resume') {
                throw new ZCodeRpcError('Session not found', -32010, { code: 'sessionNotFound' })
            }
            if (method === 'session/create') return { session: { sessionId: 'sess_new' } }
            return {}
        })

        await backend.newSession({ cwd: '/work', mcpServers })
        const promptPromise = backend.prompt('sess_old', [{ type: 'text', text: 'hi' }], () => {})
        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        await promptPromise

        const createCalls = fakeTransport.request.mock.calls.filter((c) => c[0] === 'session/create')
        expect(createCalls).toHaveLength(2)
        expect(createCalls[1][1]).toMatchObject({ mcpServers })
    })
})

describe('ZCodeSdkBackend — steerTurn (P6/P1)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('sends session/send and maps acceptance to {steered:true}', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ accepted: true, sessionId: 'sess_s' })

        const delivery = await backend.steerTurn('sess_s', 'redirect me')

        expect(delivery).toEqual({ steered: true })
        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/send')
        expect(call?.[1]).toEqual({ sessionId: 'sess_s', content: 'redirect me' })
    })

    it('maps the -32010 wire guard to {steered:false, reason:"prompt_running"}', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockRejectedValue(
            new ZCodeRpcError('A prompt is already running for this session', -32010),
        )

        const delivery = await backend.steerTurn('sess_s', 'redirect me')

        expect(delivery).toEqual({ steered: false, reason: 'prompt_running' })
    })

    it('maps any other error to {steered:false, reason:<message>}', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockRejectedValue(new Error('session exploded'))

        expect(await backend.steerTurn('sess_s', 'x')).toEqual({ steered: false, reason: 'session exploded' })
    })
})

describe('ZCodeSdkBackend — turn activity + steer envelopes (P6/P1)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('sets turnActive during a prompt and clears it on a terminal turn_complete', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ accepted: true, sessionId: 'sess_t', eventSeq: 0, events: [] })
        const promptPromise = backend.prompt('sess_t', [{ type: 'text', text: 'hi' }], () => {})

        await vi.waitFor(() => expect(backend.isTurnActive()).toBe(true))
        eventHandler()({ method: 'session/event', params: { payload: { stopReason: 'stop' } } })
        await promptPromise

        expect(backend.isTurnActive()).toBe(false)
    })

    it('marks the turn active on a top-level turn.steerQueued and forwards the envelope', async () => {
        const backend = makeBackend()
        await backend.initialize()
        const seen: Array<[string, unknown]> = []
        backend.onSteerEvent((kind, payload) => seen.push([kind, payload]))

        eventHandler()({
            method: 'turn.steerQueued',
            params: { pendingInputId: 'pi_1', inputPreview: 'hello', targetTurnId: 'turn_1', queueLength: 1 },
        })

        expect(seen).toEqual([[
            'queued',
            { pendingInputId: 'pi_1', inputPreview: 'hello', targetTurnId: 'turn_1', queueLength: 1 },
        ]])
        expect(backend.isTurnActive()).toBe(true)

        eventHandler()({ method: 'turn.completed', params: {} })
        expect(backend.isTurnActive()).toBe(false)
    })

    it('forwards steer envelopes riding on session/event payload.type', async () => {
        const backend = makeBackend()
        await backend.initialize()
        const seen: Array<[string, unknown]> = []
        backend.onSteerEvent((kind, payload) => seen.push([kind, payload]))

        eventHandler()({
            method: 'session/event',
            params: { payload: { type: 'turn.steerDrained', pendingInputIds: ['pi_1'], injectedMessageIds: ['m1'] } },
        })

        expect(seen).toEqual([[
            'drained',
            { type: 'turn.steerDrained', pendingInputIds: ['pi_1'], injectedMessageIds: ['m1'] },
        ]])
    })

    it('clears turnActive on a turn-completed computer-use operation event', async () => {
        const backend = makeBackend()
        await backend.initialize()
        eventHandler()({ method: 'turn.steerQueued', params: { pendingInputId: 'pi_x' } })
        expect(backend.isTurnActive()).toBe(true)

        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        expect(backend.isTurnActive()).toBe(false)
    })
})

describe('ZCodeSdkBackend — usage / fork / compact / subagents (P6/P4)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('requests session/usage with the session id', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ sessionId: 'sess_u', totalTokens: 38853 })

        const usage = await backend.getUsage('sess_u')

        expect(usage.totalTokens).toBe(38853)
        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/usage')
        expect(call?.[1]).toEqual({ sessionId: 'sess_u' })
    })

    it('forks from the latest checkpoint by default and re-points the session id', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({
            session: { sessionId: 'sess_a' },
            forkedSessionId: 'sess_b',
            parentSessionId: 'sess_a',
            targetCheckpointId: 'cp_1',
        })
        await backend.newSession({ cwd: '/work', mcpServers: [] })
        expect(backend.getCurrentSessionId()).toBe('sess_a')

        const forked = await backend.forkSession('sess_a')

        expect(forked.forkedSessionId).toBe('sess_b')
        expect(backend.getCurrentSessionId()).toBe('sess_b')
        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/fork')
        expect(call?.[1]).toEqual({ sessionId: 'sess_a', target: { kind: 'latestCheckpoint' } })
    })

    it('passes an explicit fork target through', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ forkedSessionId: 'sess_b' })

        await backend.forkSession('sess_a', { kind: 'message', messageId: 'msg_9' })

        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/fork')
        expect(call?.[1]).toEqual({ sessionId: 'sess_a', target: { kind: 'message', messageId: 'msg_9' } })
    })

    it('requests session/compact with trimmed instructions, omitting empty ones', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ response: '', snapshot: {} })

        await backend.compactSession('sess_c', '  keep it brief  ')
        await backend.compactSession('sess_c')

        const calls = fakeTransport.request.mock.calls.filter((c) => c[0] === 'session/compact')
        expect(calls[0][1]).toEqual({ sessionId: 'sess_c', instructions: 'keep it brief' })
        expect(calls[1][1]).toEqual({ sessionId: 'sess_c' })
    })

    it('requests session/subagents with the session id', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ childSessionIds: [], running: [], ended: { total: 0, items: [] } })

        await backend.getSubagents('sess_g')

        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/subagents')
        expect(call?.[1]).toEqual({ sessionId: 'sess_g' })
    })
})

describe('ZCodeSdkBackend — message boundary index (P5-c)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('rides the first localId as inputId and maps the batch after the turn', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockImplementation(async (method: string, params: Record<string, unknown> | undefined) => {
            if (method === 'session/create') return { session: { sessionId: 'sess_b' } }
            if (method === 'session/messages') {
                return {
                    messages: [
                        { info: { messageId: 'msg_old', role: 'user', semantics: { origin: 'real_user' } } },
                        { info: { messageId: 'msg_syn', role: 'user', semantics: { origin: 'agent_runtime' }, synthetic: true } },
                        { info: { messageId: 'msg_new', role: 'user', semantics: { origin: 'real_user' } } },
                        { info: { messageId: 'msg_asst', role: 'assistant', semantics: { origin: 'agent_runtime' } } },
                    ],
                }
            }
            return { accepted: true, sessionId: params?.sessionId }
        })
        await backend.newSession({ cwd: '/work', mcpServers: [] })

        backend.noteBoundarySend(['local-1', 'local-2'])
        const promptPromise = backend.prompt('sess_b', [{ type: 'text', text: 'hi' }], () => {})

        await vi.waitFor(() => {
            const sendCall = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/send')
            expect(sendCall?.[1]).toMatchObject({ inputId: 'local-1' })
        })
        eventHandler()({ method: 'session/event', params: { payload: { stopReason: 'stop' } } })
        await promptPromise

        await backend.syncTurnBoundaries('sess_b')

        expect(backend.findBoundaryMessageId('local-1')).toBe('msg_new')
        expect(backend.findBoundaryMessageId('local-2')).toBe('msg_new')
        expect(backend.findBoundaryMessageId('local-9')).toBeNull()
    })

    it('is a no-op when no send was noted', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/create') return { session: { sessionId: 'sess_b' } }
            return { messages: [] }
        })

        await backend.syncTurnBoundaries('sess_b')

        expect(requestedMethods()).not.toContain('session/messages')
    })

    it('does not re-map an already-indexed message', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/create') return { session: { sessionId: 'sess_b' } }
            if (method === 'session/messages') {
                return {
                    messages: [
                        { info: { messageId: 'msg_x', role: 'user', semantics: { origin: 'real_user' } } },
                    ],
                }
            }
            return { accepted: true }
        })
        await backend.newSession({ cwd: '/work', mcpServers: [] })

        backend.noteBoundarySend(['local-1'])
        const p1 = backend.prompt('sess_b', [{ type: 'text', text: 'hi' }], () => {})
        eventHandler()({ method: 'session/event', params: { payload: { stopReason: 'stop' } } })
        await p1
        await backend.syncTurnBoundaries('sess_b')
        expect(backend.findBoundaryMessageId('local-1')).toBe('msg_x')

        // Second turn, same (already indexed) message list → no new mapping,
        // and the pending localId stays unmapped rather than stealing msg_x.
        backend.noteBoundarySend(['local-2'])
        const p2 = backend.prompt('sess_b', [{ type: 'text', text: 'again' }], () => {})
        eventHandler()({ method: 'session/event', params: { payload: { stopReason: 'stop' } } })
        await p2
        await backend.syncTurnBoundaries('sess_b')
        expect(backend.findBoundaryMessageId('local-2')).toBeNull()
    })

    it('swallows a messages query failure (best-effort)', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/create') return { session: { sessionId: 'sess_b' } }
            if (method === 'session/messages') throw new ZCodeRpcError('boom', -32603)
            return { accepted: true }
        })
        await backend.newSession({ cwd: '/work', mcpServers: [] })
        backend.noteBoundarySend(['local-1'])

        await backend.syncTurnBoundaries('sess_b')

        expect(backend.findBoundaryMessageId('local-1')).toBeNull()
    })
})

describe('ZCodeSdkBackend — session/goal (G1)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    const goalTarget = { targetId: 't1', objective: 'Ship parity', sessionId: 'sess_g', status: 'active', createdAt: 1, updatedAt: 2, tokensUsed: 0, timeUsedSeconds: 0 }

    it('getGoal extracts projection.target and reports busy on -32010', async () => {
        const backend = makeBackend()
        await backend.initialize()
        let calls = 0
        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method !== 'session/goal') return {}
            calls++
            if (calls === 1) return { response: 'Goal active', snapshot: { projection: { target: goalTarget } } }
            throw new ZCodeRpcError('Cannot manage goals while a prompt is running', -32010)
        })

        const view1 = await backend.getGoal('sess_g')
        expect(view1.target?.objective).toBe('Ship parity')
        expect(view1.busy).toBe(false)

        const view2 = await backend.getGoal('sess_g')
        expect(view2).toEqual({ target: null, busy: true })
        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/goal')
        expect(call?.[1]).toEqual({ sessionId: 'sess_g', action: 'show' })
    })

    it('setGoal/replaceGoal carry the objective; clear/pause/resume are bare', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ response: '', snapshot: {} })

        await backend.setGoal('sess_g', 'do A')
        await backend.replaceGoal('sess_g', 'do B')
        await backend.clearGoal('sess_g')
        await backend.pauseGoal('sess_g')
        await backend.resumeGoal('sess_g')

        const calls = fakeTransport.request.mock.calls.filter((c) => c[0] === 'session/goal').map((c) => c[1])
        expect(calls).toEqual([
            { sessionId: 'sess_g', action: 'set', objective: 'do A' },
            { sessionId: 'sess_g', action: 'replace', objective: 'do B' },
            { sessionId: 'sess_g', action: 'clear' },
            { sessionId: 'sess_g', action: 'pause' },
            { sessionId: 'sess_g', action: 'resume' },
        ])
    })

    it('turn-started operation events mark the backend busy (goal control turns)', async () => {
        const backend = makeBackend()
        await backend.initialize()
        expect(backend.isTurnActive()).toBe(false)

        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-started' } })
        expect(backend.isTurnActive()).toBe(true)

        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        expect(backend.isTurnActive()).toBe(false)
    })
})

describe('ZCodeSdkBackend — titles + goal control turns + busy retry', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('forwards titleUpdated envelopes and kindless title events', async () => {
        const backend = makeBackend()
        await backend.initialize()
        const titles: Array<[string, string | undefined]> = []
        backend.onTitle((t, s) => titles.push([t, s]))

        eventHandler()({
            method: 'session/event',
            params: { payload: { type: 'session.titleUpdated', title: 'Generated Title', previousTitle: 'Old', source: 'generated' } },
        })
        eventHandler()({
            method: 'session/event',
            params: { payload: { title: 'Kindless Title', previousTitle: 'Old' } },
        })

        expect(titles).toEqual([['Generated Title', 'generated'], ['Kindless Title', undefined]])
    })

    it('marks the turn active when session/goal set starts a control turn', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ response: 'Goal active', snapshot: {}, startedTurn: true })
        expect(backend.isTurnActive()).toBe(false)

        await backend.setGoal('sess_g', 'x')

        expect(backend.isTurnActive()).toBe(true)
    })

    it('waits out a -32010 busy turn and retries the send', async () => {
        const backend = makeBackend()
        await backend.initialize()
        let sends = 0
        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [], sessionId: 'sess_b' }
            if (method === 'session/create') return { session: { sessionId: 'sess_b' } }
            if (method === 'session/send') {
                sends++
                if (sends === 1) throw new ZCodeRpcError('A prompt is already running for this session', -32010)
                return { accepted: true }
            }
            return {}
        })
        await backend.newSession({ cwd: '/work', mcpServers: [] })
        // A goal control turn is running (startedTurn flips turnActive).
        fakeTransport.request.mockResolvedValueOnce({ response: 'Goal active', snapshot: {}, startedTurn: true })
        await backend.setGoal('sess_g', 'x')

        const promptPromise = backend.prompt('sess_b', [{ type: 'text', text: 'hi' }], () => {})
        await vi.waitFor(() => expect(sends).toBe(1), { timeout: 5000 })

        // The turn ends mid-wait → the send retries.
        setTimeout(() => {
            eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        }, 1500)
        await vi.waitFor(() => expect(sends).toBe(2), { timeout: 10000 })

        // The retried send is a live turn now — complete it to settle prompt().
        setTimeout(() => {
            eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        }, 2500)
        await promptPromise
        expect(sends).toBe(2)
    })

    it('retries sends through repeated -32010 when no turn events arrive', async () => {
        const backend = makeBackend()
        await backend.initialize()
        let sends = 0
        fakeTransport.request.mockImplementation(async (method: string) => {
            if (method === 'session/subscribe') return { eventSeq: 0, events: [], sessionId: 'sess_b' }
            if (method === 'session/create') return { session: { sessionId: 'sess_b' } }
            if (method === 'session/send') {
                sends++
                if (sends <= 2) throw new ZCodeRpcError('A prompt is already running for this session', -32010)
                return { accepted: true }
            }
            return {}
        })
        await backend.newSession({ cwd: '/work', mcpServers: [] })

        const promptPromise = backend.prompt('sess_b', [{ type: 'text', text: 'hi' }], () => {})
        // turnActive stays false the whole time (a FOREIGN turn runs on
        // another process and no events reach this subscription) — the
        // bounded retry loop must carry the send through, not waitForIdleTurn.
        // (sends races 1→2 within ms, so assert ranges, not exact counts.)
        await vi.waitFor(() => expect(sends).toBeGreaterThanOrEqual(1), { timeout: 5000 })
        await vi.waitFor(() => expect(sends).toBe(3), { timeout: 15000 })

        await new Promise((resolve) => setTimeout(resolve, 300))
        eventHandler()({ method: 'computer-use/operation-event', params: { kind: 'turn-completed' } })
        await promptPromise
        expect(sends).toBe(3)
    }, 20000)
})

describe('ZCodeSdkBackend — usage/stats (G3)', () => {
    it('requests the cross-session aggregation with range and time zone', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ range: '7d', totals: { totalTokens: 42 } })

        const stats = await backend.getUsageStats('7d', 'Asia/Shanghai')

        expect((stats.totals as { totalTokens?: number })?.totalTokens).toBe(42)
        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'usage/stats')
        expect(call?.[1]).toEqual({ range: '7d', timeZone: 'Asia/Shanghai' })
    })
})

describe('ZCodeSdkBackend — resume backfill (title + recent messages)', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    // Probe-verified record shapes: visible user prompt, synthetic todo
    // reminder (model-only + hidden uiVisibility), assistant message with
    // step-start/reasoning/text parts, and a tool-call-only assistant round.
    function resumeResponse() {
        return {
            session: { sessionId: 'sess_x', title: 'Hapi GitHub项目', titleSource: 'generated' },
            messages: [
                { info: { messageId: 'm1', role: 'user', semantics: { origin: 'real_user', uiVisibility: 'visible' } }, parts: [{ type: 'text', text: 'hello' }] },
                { info: { messageId: 'm2', role: 'user', synthetic: true, visibility: 'model-only', semantics: { kind: 'todo_reminder', uiVisibility: 'hidden' } }, parts: [{ type: 'text', text: 'reminder noise' }] },
                { info: { messageId: 'm3', role: 'assistant', semantics: { kind: 'assistant_response', uiVisibility: 'visible' } }, parts: [{ type: 'step-start' }, { type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'reply one' }] },
                { info: { messageId: 'm4', role: 'assistant' }, parts: [{ type: 'tool', name: 'Bash' }] },
            ],
        }
    }

    it('captures the native title and filters visible messages from the resume response', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue(resumeResponse())

        const sid = await backend.loadSession({ cwd: '/work', sessionId: 'sess_x', mcpServers: [] })

        expect(sid).toBe('sess_x')
        expect(backend.getResumeTitle()).toBe('Hapi GitHub项目')
        expect(backend.getRecentMessages(5)).toEqual([
            { messageId: 'm1', role: 'user', text: 'hello' },
            { messageId: 'm3', role: 'assistant', text: 'reply one' },
        ])
    })

    it('keeps only the most recent count messages', async () => {
        const backend = makeBackend()
        await backend.initialize()
        const messages = Array.from({ length: 8 }, (_, i) => ({
            info: { messageId: `m${i}`, role: 'user', semantics: { origin: 'real_user' } },
            parts: [{ type: 'text', text: `prompt ${i}` }],
        }))
        fakeTransport.request.mockResolvedValue({ session: { sessionId: 'sess_x', title: 'T' }, messages })

        await backend.loadSession({ cwd: '/work', sessionId: 'sess_x', mcpServers: [] })

        const recent = backend.getRecentMessages(5)
        expect(recent).toHaveLength(5)
        expect(recent[0].text).toBe('prompt 3')
        expect(recent[4].text).toBe('prompt 7')
    })

    it('clears the snapshot on newSession', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue(resumeResponse())
        await backend.loadSession({ cwd: '/work', sessionId: 'sess_x', mcpServers: [] })
        expect(backend.getResumeTitle()).toBe('Hapi GitHub项目')

        fakeTransport.request.mockResolvedValue({ session: { sessionId: 'sess_new' } })
        await backend.newSession({ cwd: '/work', mcpServers: [] })

        expect(backend.getResumeTitle()).toBeUndefined()
        expect(backend.getRecentMessages(5)).toEqual([])
    })

    it('subscribes to the session stream without sending', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({ session: { sessionId: 'sess_x' } })

        await backend.subscribeToSession('sess_x')

        const call = fakeTransport.request.mock.calls.find((c) => c[0] === 'session/subscribe')
        expect(call?.[1]).toEqual({ sessionId: 'sess_x', deliveryKind: 'web-remote-replayable' })
    })

    it('seeds the config cache from the resume settings snapshot', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({
            session: { sessionId: 'sess_x', title: 'T' },
            messages: [],
            settings: {
                mode: { current: 'yolo' },
                model: {
                    available: [{ ref: { providerId: 'qwen-local', modelId: 'qwen4-v100' }, label: 'qwen4-v100' }],
                    // settings carry `current` as an OBJECT (state.updated uses
                    // a plain string) — the cache must normalize both.
                    current: { providerId: 'qwen-local', modelId: 'qwen4-v100', options: { reasoningLevel: 'enabled' } },
                },
                thoughtLevel: { available: [{ value: 'enabled', label: 'enabled' }], current: 'enabled' },
            },
        })

        await backend.loadSession({ cwd: '/work', sessionId: 'sess_x', mcpServers: [] })

        expect(backend.getSessionModelsMetadata('sess_x')).toEqual({
            availableModels: [{ modelId: 'qwen4-v100', name: 'qwen4-v100' }],
            currentModelId: 'qwen4-v100',
        })
        expect(backend.getCurrentMode()).toBe('yolo')
        expect(backend.getThoughtLevelConfigOption('sess_x')?.currentValue).toBe('enabled')
        expect(backend.getThoughtLevelConfigOption('sess_x')?.options).toEqual([{ value: 'enabled', name: 'enabled' }])
    })

    it('exposes the full visible history, mirror pulls, and the event cursor', async () => {
        const backend = makeBackend()
        await backend.initialize()
        fakeTransport.request.mockResolvedValue({
            session: { sessionId: 'sess_x', title: 'T' },
            runtime: { eventSeq: 42 },
            messages: [
                { info: { messageId: 'm1', role: 'user', semantics: { origin: 'real_user' } }, parts: [{ type: 'text', text: 'one' }] },
                { info: { messageId: 'm2', role: 'user', synthetic: true, visibility: 'model-only' }, parts: [{ type: 'text', text: 'noise' }] },
                { info: { messageId: 'm3', role: 'assistant', parentMessageId: 'm1' }, parts: [{ type: 'text', text: 'three' }] },
                { info: { messageId: 'm4', role: 'user' }, parts: [{ type: 'text', text: 'four' }] },
            ],
        })
        await backend.loadSession({ cwd: '/work', sessionId: 'sess_x', mcpServers: [] })

        expect(backend.getResumeEventSeq()).toBe(42)
        expect(backend.getResumeRecords().map(r => r.info?.messageId)).toEqual(['m1', 'm3', 'm4'])
        expect(backend.getResumeRecords(2).map(r => r.info?.messageId)).toEqual(['m3', 'm4'])

        fakeTransport.request.mockResolvedValue({ messages: [{ info: { messageId: 'm5', role: 'user' }, parts: [] }] })
        expect(await backend.pullMessages('sess_x', 'm4', 50)).toHaveLength(1)
        const msgCall = fakeTransport.request.mock.calls.find(c => c[0] === 'session/messages')
        expect(msgCall?.[1]).toEqual({ sessionId: 'sess_x', limit: 50, afterMessageId: 'm4' })

        fakeTransport.request.mockResolvedValue({ events: [{ seq: 43, payload: { type: 'session.titleUpdated', title: 'New' } }] })
        expect(await backend.pullEvents('sess_x', 42, 50)).toHaveLength(1)
        const evtCall = fakeTransport.request.mock.calls.find(c => c[0] === 'session/events')
        expect(evtCall?.[1]).toEqual({ sessionId: 'sess_x', limit: 50, afterSeq: 42 })
    })

    it('fires onTurnStarted from the turn.started envelope', async () => {
        const backend = makeBackend()
        await backend.initialize()
        const seen: string[] = []
        backend.onTurnStarted((id) => seen.push(id))

        eventHandler()({ method: 'session/event', params: { payload: { type: 'turn.started', messageId: 'pm1', inputId: 'li1' } } })

        expect(seen).toEqual(['pm1'])
    })
})
