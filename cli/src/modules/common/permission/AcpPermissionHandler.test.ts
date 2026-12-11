import { describe, expect, it, vi } from 'vitest'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import type { ApiSessionClient } from '@/api/apiSession'
import type { PermissionMode, Metadata } from '@hapi/protocol/types'
import { PERMISSION_REQUEST_NOT_FOUND_MESSAGE } from '@hapi/protocol/rpcMethods'
import { AcpPermissionHandler } from './AcpPermissionHandler'

function setup(mode: PermissionMode, options?: ConstructorParameters<typeof AcpPermissionHandler>[3]) {
    let onRequest: ((request: PermissionRequest) => void) | null = null
    const backend = {
        onPermissionRequest: vi.fn((handler: (request: PermissionRequest) => void) => { onRequest = handler }),
        respondToPermission: vi.fn(async () => {}),
        cancelPrompt: vi.fn(async () => {})
    }
    const client = {
        updateAgentState: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    }
    new AcpPermissionHandler(
        client as unknown as ApiSessionClient,
        backend as unknown as AgentBackend,
        () => mode,
        options
    )
    return { backend, client, request: (request: PermissionRequest) => onRequest!(request) }
}

function setupWithHandler(
    mode: PermissionMode,
    options?: ConstructorParameters<typeof AcpPermissionHandler>[3],
    flavor: Metadata['flavor'] = 'dsh'
) {
    let onRequest: ((request: PermissionRequest) => void) | null = null
    const backend = {
        onPermissionRequest: vi.fn((h: (request: PermissionRequest) => void) => { onRequest = h }),
        respondToPermission: vi.fn<AgentBackend['respondToPermission']>(async () => {}),
        cancelPrompt: vi.fn(async () => {})
    }
    const client = {
        getMetadata: () => ({ flavor }),
        updateAgentState: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    }
    const handler = new AcpPermissionHandler(
        client as unknown as ApiSessionClient,
        backend as unknown as AgentBackend,
        () => mode,
        options
    )
    return { backend, client, handler, request: (request: PermissionRequest) => onRequest!(request) }
}

const commandRequest: PermissionRequest = {
    id: 'perm-1',
    sessionId: 'acp-1',
    toolCallId: 'call_1',
    // agy titles a run_command request with the command line itself.
    title: 'grep -n think notes.md',
    kind: 'execute',
    rawInput: { CommandLine: 'grep -n think notes.md' },
    options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ]
}

describe('AcpPermissionHandler auto-approval rules', () => {
    it('auto-approves a tool name hint by default', async () => {
        const { backend, request } = setup('default')

        request(commandRequest)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            commandRequest,
            { outcome: 'selected', optionId: 'allow' }
        ))
    })

    it('asks the user when the agent disables the name and id hints', () => {
        const { backend, client, request } = setup('default', { autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] } })

        request(commandRequest)

        expect(backend.respondToPermission).not.toHaveBeenCalled()
        const update = client.updateAgentState.mock.calls[0]![0] as (state: object) => { requests: Record<string, unknown> }
        expect(update({}).requests['perm-1']).toMatchObject({
            tool: 'grep -n think notes.md',
            toolCallId: 'call_1'
        })
    })

    it('still approves everything in an always-approve mode without hints', async () => {
        const { backend, request } = setup('always-proceed', { autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] } })

        request(commandRequest)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            commandRequest,
            { outcome: 'selected', optionId: 'allow' }
        ))
    })

    const offersAlways: PermissionRequest = {
        ...commandRequest,
        options: [
            { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
        ]
    }

    it('grants an always-approve request for the session by default', async () => {
        const { backend, request } = setup('always-proceed')

        request(offersAlways)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1', offersAlways, { outcome: 'selected', optionId: 'always' }
        ))
    })

    it('answers automatic approvals once when the agent asks for it', async () => {
        const { backend, request } = setup('always-proceed', { autoApproveOnce: true })

        request(offersAlways)

        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1', offersAlways, { outcome: 'selected', optionId: 'once' }
        ))
    })

    it('reports how long a request waited for the user, and only those', async () => {
        const waits: string[] = []
        const { request, handler } = setupWithHandler('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] },
            onUserWait: () => {
                waits.push('start')
                return () => waits.push('end')
            }
        })

        request(commandRequest)
        await handler.cancelAll('Prompt finished')
        await handler.cancelAll('Prompt finished')

        expect(waits).toEqual(['start', 'end'])

        const auto = setupWithHandler('always-proceed', { onUserWait: () => { throw new Error('not a user wait') } })
        auto.request(commandRequest)
    })

    it('never auto-answers a request the agent marks as needing the user', () => {
        const { backend, client, request } = setup('always-proceed', { requiresUser: () => true })

        request(commandRequest)

        expect(backend.respondToPermission).not.toHaveBeenCalled()
        const update = client.updateAgentState.mock.calls[0]![0] as (state: object) => { requests: Record<string, unknown> }
        expect(update({}).requests['perm-1']).toBeDefined()
    })

    it('evaluates resolveAutoApproval below requiresUser and falls back to autoApprovalRules when null', async () => {
        const { backend, request } = setup('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] },
            resolveAutoApproval: (req) => req.id === 'perm-allow' ? 'approved' : null
        })

        request({ ...commandRequest, id: 'perm-allow' })
        await vi.waitFor(() => expect(backend.respondToPermission).toHaveBeenCalledWith(
            'acp-1',
            expect.objectContaining({ id: 'perm-allow' }),
            { outcome: 'selected', optionId: 'allow' }
        ))

        backend.respondToPermission.mockClear()
        request({ ...commandRequest, id: 'perm-ask' })
        expect(backend.respondToPermission).not.toHaveBeenCalled()

        const gated = setup('request-review', {
            requiresUser: () => true,
            resolveAutoApproval: () => 'approved'
        })
        gated.request(commandRequest)
        expect(gated.backend.respondToPermission).not.toHaveBeenCalled()
    })
})

describe('AcpPermissionHandler questions for the user', () => {
    const questionInput = { questions: [{ question: 'RED or BLUE?', header: null, options: [{ label: 'RED', description: null }], multiSelect: false }] }

    function answerQuestion(client: ReturnType<typeof setupWithHandler>['client'], response: Record<string, unknown>) {
        const register = client.rpcHandlerManager.registerHandler.mock.calls[0]!
        const permissionRpc = register[1] as (payload: unknown) => Promise<void>
        return permissionRpc(response)
    }

    it.each(['request-review', 'always-proceed', 'yolo', 'bypassPermissions'] as const)(
        'waits for the user in %s and returns their answers',
        async (mode) => {
            const waits: string[] = []
            const { client, handler, backend } = setupWithHandler(mode, {
                onUserWait: () => {
                    waits.push('start')
                    return () => waits.push('end')
                }
            })
            const answer = handler.askUser('call_q', 'AskUserQuestion', questionInput)
            expect(handler.hasPendingRequests()).toBe(true)
            const update = client.updateAgentState.mock.calls.at(-1)![0] as (state: object) => { requests: Record<string, { tool: string }> }
            expect(update({}).requests['call_q']).toMatchObject({ tool: 'AskUserQuestion', arguments: questionInput })

            await answerQuestion(client, { id: 'call_q', approved: true, answers: { '0': ['RED'] } })

            await expect(answer).resolves.toEqual({ decision: 'approved', answers: { '0': ['RED'] } })
            expect(handler.hasPendingRequests()).toBe(false)
            expect(backend.respondToPermission).not.toHaveBeenCalled()
            expect(waits).toEqual(['start', 'end'])
        }
    )

    it('reports a declined question, and cancels an open one when everything is cancelled', async () => {
        const { client, handler } = setupWithHandler('request-review')
        const declined = handler.askUser('call_a', 'AskUserQuestion', questionInput)
        await answerQuestion(client, { id: 'call_a', approved: false, decision: 'denied' })
        await expect(declined).resolves.toEqual({ decision: 'denied' })

        const open = handler.askUser('call_b', 'AskUserQuestion', questionInput)
        await handler.cancelAll('User aborted')
        await expect(open).resolves.toEqual({ decision: 'abort' })
        expect(handler.hasPendingRequests()).toBe(false)
    })

    it('cancels an open question even when replying to a permission request fails', async () => {
        const { backend, handler, request } = setupWithHandler('request-review', {
            autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [] }
        })
        request(commandRequest)
        const open = handler.askUser('call_b', 'AskUserQuestion', questionInput)
        backend.respondToPermission.mockRejectedValueOnce(new Error('agy is gone'))

        await expect(handler.cancelAll('Antigravity stopped')).rejects.toThrow('agy is gone')
        await expect(open).resolves.toEqual({ decision: 'abort' })
    })

    it('keeps native questions through a scoped teardown and retires only the aborted request', async () => {
        const { client, handler } = setupWithHandler('yolo')
        const state = () => client.updateAgentState.mock.calls.reduce(
            (state, [apply]) => apply(state), {} as {
                requests: Record<string, { toolCallId?: string }>
                completedRequests: Record<string, { status?: string; decision?: string; toolCallId?: string }>
            }
        )
        const left = new AbortController()
        const right = new AbortController()
        const leftAnswer = handler.askUserUntilCancelled('native_left', 'AskUserQuestion', questionInput, left.signal, 'tool-left')
        const rightAnswer = handler.askUserUntilCancelled('native_right', 'AskUserQuestion', questionInput, right.signal, 'tool-right')
        const plain = handler.askUser('plain_1', 'AskUserQuestion', questionInput)
        expect(Object.keys(state().requests)).toEqual(['native_left', 'native_right', 'plain_1'])
        expect(state().requests['native_right']?.toolCallId).toBe('tool-right')
        expect(state().requests['plain_1']?.toolCallId).toBeUndefined()

        // A teardown that keeps native questions settles only the ordinary
        // question; the native cards stay answerable because the agent-side
        // abort retires them through their own signals.
        await handler.cancelAll('Stopping ACP approvals', { keepNativeQuestions: true })
        await expect(plain).resolves.toEqual({ decision: 'abort' })
        expect(Object.keys(state().requests)).toEqual(['native_left', 'native_right'])
        expect(state().completedRequests['plain_1']).toMatchObject({ status: 'canceled', decision: 'abort' })

        // Only the aborted request's card is withdrawn; its sibling stays.
        left.abort()
        await expect(leftAnswer).resolves.toEqual({ decision: 'abort' })
        expect(Object.keys(state().requests)).toEqual(['native_right'])
        expect(state().completedRequests['native_left']).toMatchObject({ status: 'canceled', decision: 'abort', toolCallId: 'tool-left' })

        const approved = { id: 'native_right', approved: true, answers: { '0': ['RED'] } }
        await answerQuestion(client, approved)
        await expect(rightAnswer).resolves.toEqual({ decision: 'approved', answers: { '0': ['RED'] } })
        await expect(answerQuestion(client, approved)).rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        expect(state().completedRequests['native_right']).toMatchObject({ status: 'approved', toolCallId: 'tool-right' })
        expect(handler.hasPendingRequests()).toBe(false)
    })

    it('settles a native question as an abort, never as a skip or denial, and drops late answers', async () => {
        const { client, handler } = setupWithHandler('request-review')
        const controller = new AbortController()
        const answer = handler.askUserUntilCancelled('native_1', 'AskUserQuestion', questionInput, controller.signal)

        // The wrapper settles only through the underlying askUser promise,
        // so this await also proves the stored resolver ran (no leak of a
        // permanently pending question promise).
        controller.abort()
        await expect(answer).resolves.toEqual({ decision: 'abort' })
        expect(handler.hasPendingRequests()).toBe(false)

        // No listener accepted this answer; the Hub must not report success.
        await expect(answerQuestion(client, {
            id: 'native_1', approved: true, answers: { '0': ['RED'] }
        })).rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        const state = client.updateAgentState.mock.calls.reduce(
            (state, [apply]) => apply(state), {} as { completedRequests: Record<string, { status?: string; decision?: string }> }
        )
        expect(state.completedRequests['native_1']).toMatchObject({ status: 'canceled', decision: 'abort' })
    })

    it('stays clean across repeated cancellation of the same question', async () => {
        const { client, handler } = setupWithHandler('request-review')
        const controller = new AbortController()
        const answer = handler.askUserUntilCancelled('native_1', 'AskUserQuestion', questionInput, controller.signal)

        controller.abort()
        controller.abort()
        await expect(answer).resolves.toEqual({ decision: 'abort' })
        // Teardowns after settlement find no registration and change nothing.
        await handler.cancelAll('User aborted', { keepNativeQuestions: true })
        await handler.cancelAll('Session ended')
        await expect(answerQuestion(client, { id: 'native_1', approved: false, decision: 'denied' }))
            .rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)

        const state = client.updateAgentState.mock.calls.reduce(
            (state, [apply]) => apply(state), {} as {
                requests: Record<string, unknown>
                completedRequests: Record<string, { status?: string; decision?: string }>
            }
        )
        expect(state.requests).toEqual({})
        expect(state.completedRequests['native_1']).toMatchObject({ status: 'canceled', decision: 'abort' })
        expect(handler.hasPendingRequests()).toBe(false)
    })

    it('rejects late answers during cancelAll before other backend permission replies finish', async () => {
        const { client, handler, request, backend } = setupWithHandler('request-review', { requiresUser: () => true })
        request(commandRequest)
        const native = handler.askUserUntilCancelled('native_1', 'AskUserQuestion', questionInput, new AbortController().signal)
        let finishBackendReply!: () => void
        backend.respondToPermission.mockImplementationOnce(() => new Promise<void>(resolve => { finishBackendReply = resolve }))
        const stopping = handler.cancelAll('Session ended')

        try {
            await expect(native).resolves.toEqual({ decision: 'abort' })
            await expect(answerQuestion(client, { id: 'native_1', approved: true, answers: { '0': ['RED'] } }))
                .rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        } finally {
            finishBackendReply()
            await stopping
        }
    })

    it('rejects stale DSH native IDs not registered by this handler, but not ordinary ACP IDs', async () => {
        const id = 'askuser-11111111-1111-4111-8111-111111111111'
        const response = { id, approved: true, answers: { '0': ['RED'] } }
        const dsh = setupWithHandler('request-review')
        await expect(answerQuestion(dsh.client, response)).rejects.toThrow(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        await expect(answerQuestion(dsh.client, { ...response, id: 'ordinary-missing' })).resolves.toBeUndefined()

        for (const flavor of ['agy', 'kimi'] as const) {
            const other = setupWithHandler('request-review', undefined, flavor)
            await expect(answerQuestion(other.client, response)).resolves.toBeUndefined()
        }
    })
})
