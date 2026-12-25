import { describe, expect, it, vi } from 'vitest'
import { PermissionAdapter } from '@/agent/permissionAdapter'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import type { ApiSessionClient } from '@/api/apiSession'
import { CopilotPermissionHandler } from '@/copilot/utils/permissionHandler'
import { GrokPermissionHandler } from '@/grok/utils/permissionHandler'
import { OpencodePermissionHandler } from '@/opencode/utils/permissionHandler'
import { AcpPermissionHandler } from './AcpPermissionHandler'

const request: PermissionRequest = {
    id: 'r1',
    sessionId: 'agent-session',
    toolCallId: 'r1',
    title: 'Run command',
    kind: 'execute',
    rawInput: { command: 'rm x' },
    options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }]
}

describe('denying a request that offers only an allow option', () => {
    it.each<[string, (session: ApiSessionClient, backend: AgentBackend) => unknown]>([
        ['PermissionAdapter', (session, backend) => new PermissionAdapter(session, backend)],
        ['AcpPermissionHandler', (session, backend) => new AcpPermissionHandler(session, backend, () => 'default')],
        ['GrokPermissionHandler', (session, backend) => new GrokPermissionHandler(session, backend, () => 'default')],
        ['OpencodePermissionHandler', (session, backend) => new OpencodePermissionHandler(session, backend, () => 'default')],
        ['CopilotPermissionHandler', (session, backend) => new CopilotPermissionHandler(session, backend, () => 'default')]
    ])('cancels it in %s', async (_name, create) => {
        let ask: (request: PermissionRequest) => void = () => {}
        let answer: (response: unknown) => unknown = () => {}
        const respondToPermission = vi.fn(async () => {})
        const session = {
            updateAgentState: vi.fn(),
            rpcHandlerManager: { registerHandler: (_method: string, handler: typeof answer) => { answer = handler } }
        }
        const backend = {
            onPermissionRequest: (handler: typeof ask) => { ask = handler },
            cancelPrompt: vi.fn(async () => {}),
            respondToPermission
        }
        create(session as unknown as ApiSessionClient, backend as unknown as AgentBackend)

        ask(request)
        await answer({ id: 'r1', approved: false, decision: 'denied' })

        expect(respondToPermission).toHaveBeenCalledWith('agent-session', request, { outcome: 'cancelled' })
    })
})
