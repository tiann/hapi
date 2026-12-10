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