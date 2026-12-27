import { describe, expect, it, vi } from 'vitest'
import { PermissionAdapter } from '@/agent/permissionAdapter'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentState } from '@/api/types'
import { CopilotPermissionHandler } from '@/copilot/utils/permissionHandler'
import { GrokPermissionHandler } from '@/grok/utils/permissionHandler'
import { OpencodePermissionHandler } from '@/opencode/utils/permissionHandler'
import { AcpPermissionHandler } from './AcpPermissionHandler'

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }))

type Mode = 'default' | 'yolo'
type Create = (session: ApiSessionClient, backend: AgentBackend, mode: Mode) => unknown

const handlers: [string, 'session' | 'permanent', Create][] = [
    ['cursor', 'permanent', (session, backend, mode) => new PermissionAdapter(session, backend, () => mode)],
    ['kimi', 'session', (session, backend, mode) => new AcpPermissionHandler(session, backend, () => mode, {
        optionTraits: { lastingScope: 'session', abort: true }
    })],
    ['grok', 'permanent', (session, backend, mode) => new GrokPermissionHandler(session, backend, () => mode === 'yolo' ? 'bypassPermissions' : mode)],
    ['opencode', 'permanent', (session, backend, mode) => new OpencodePermissionHandler(session, backend, () => mode)],
    ['copilot', 'session', (session, backend, mode) => new CopilotPermissionHandler(session, backend, () => mode)]
]

function setup(create: Create, mode: Mode) {
    let ask: (request: PermissionRequest) => void = () => {}
    let answer: (response: unknown) => unknown = () => {}
    let state: AgentState = {}
    const respondToPermission = vi.fn(async () => {})
    const cancelPrompt = vi.fn(async () => {})
    create({
        updateAgentState: (update: (current: AgentState) => AgentState) => { state = update(state) },
        rpcHandlerManager: { registerHandler: (_method: string, handler: typeof answer) => { answer = handler } }
    } as unknown as ApiSessionClient, {
        onPermissionRequest: (handler: typeof ask) => { ask = handler },
        cancelPrompt,
        respondToPermission
    } as unknown as AgentBackend, mode)
    return {
        ask: (request: PermissionRequest) => ask(request),
        answer: (response: unknown) => answer(response),
        state: () => state,
        respondToPermission,
        cancelPrompt
    }
}

const command: PermissionRequest = {
    id: 'r1',
    sessionId: 'agent-session',
    toolCallId: 'r1',
    title: 'curl example.com',
    kind: 'execute',
    rawInput: { command: 'curl example.com' },
    options: [
        { optionId: 'always', name: 'Don\'t ask again', kind: 'allow_always' },
        { optionId: 'once', name: 'Yes, proceed', kind: 'allow_once' },
        { optionId: 'no', name: 'No', kind: 'reject_once' }
    ]
}

const planReview: PermissionRequest = {
    ...command,
    title: 'ExitPlanMode',
    kind: undefined,
    options: [
        { optionId: 'plan_opt_0', name: 'Small fix', kind: 'allow_once' },
        { optionId: 'plan_opt_1', name: 'Rewrite', kind: 'allow_once' },
        { optionId: 'plan_revise', name: 'Revise', kind: 'reject_once' }
    ]
}

const singlePlanReview: PermissionRequest = {
    ...planReview,
    options: [
        { optionId: 'plan_approve', name: 'Approve', kind: 'allow_once' },
        { optionId: 'plan_revise', name: 'Revise', kind: 'reject_once' },
        { optionId: 'plan_reject_and_exit', name: 'Reject and Exit', kind: 'reject_once' }
    ]
}

describe.each(handlers)('%s permission options', (_name, scope, create) => {
    it('lists the agent\'s options and answers with the chosen one', async () => {
        const { ask, answer, state, respondToPermission, cancelPrompt } = setup(create, 'default')
        ask(command)
        expect(state().requests?.r1?.options).toEqual([
            { id: 'once', kind: 'allow', label: 'Yes, proceed', scope: 'once' },
            { id: 'always', kind: 'allow', label: 'Don\'t ask again', scope },
            { id: 'no', kind: 'deny', label: 'No', scope: 'once' },
            { id: 'hapi:abort', kind: 'abort', label: 'Abort', action: 'abort' }
        ])

        await answer({ id: 'r1', approved: true, optionId: 'always' })
        expect(respondToPermission).toHaveBeenLastCalledWith('agent-session', command, { outcome: 'selected', optionId: 'always' })
        expect(state().completedRequests?.r1).toMatchObject({ status: 'approved', decision: 'approved_for_session' })

        ask({ ...command, id: 'r2' })
        await answer({ id: 'r2', approved: false, optionId: 'hapi:abort' })
        expect(cancelPrompt).toHaveBeenCalledOnce()
        expect(state().completedRequests?.r2).toMatchObject({ status: 'denied', decision: 'abort' })
    })

    it.each([planReview, singlePlanReview])('leaves a question or plan review to the user in YOLO', async (request) => {
        const { ask, answer, state, respondToPermission } = setup(create, 'yolo')
        ask(request)
        expect(respondToPermission).not.toHaveBeenCalled()
        expect(state().requests?.r1?.options).toHaveLength(4)

        const chosen = request.options[1]!
        await answer({ id: 'r1', approved: chosen.kind === 'allow_once', optionId: chosen.optionId })
        expect(respondToPermission).toHaveBeenCalledWith('agent-session', request, { outcome: 'selected', optionId: chosen.optionId })
    })
})
